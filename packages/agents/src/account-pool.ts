/**
 * @module @ollie/agents/account-pool
 *
 * BYOS（Bring Your Own Subscription）多账号池与 429 限流无感轮换调度器。
 *
 * 核心调度策略（对应 `docs/05-agent-runtime-and-desktop.md` 第 2 节）：
 * 1. **粘性亲和优先（Sticky Affinity）**：若当前会话上轮使用的 `preferredAccountId` 仍处于健康状态，
 *    优先继续选中该账号，保持 `native_session_key` 不变以最大化服务端 KV Prompt Cache 命中率；
 * 2. **429 冷却自动切换**：当账号触发速率限制或配额上限时，调用 `markRateLimited()` 将其置为
 *    `cooldown` 并记录 `cooldownUntil`；调度器自动跳过冷却期内账号，按 `priority` 升序切换到下一个可用账号；
 * 3. **到期自动恢复**：一旦 `now >= cooldownUntil`，该账号无需人工介入即自动重新纳入候选池。
 */

import type { AgentAccountRecord, AgentId } from "@ollie/contracts";

/**
 * BYOS 多账号池状态机与选号调度器。
 * 配合 `buildSanitizedAgentEnv()` 的物理目录隔离，实现多订阅凭据并行复用与限流自动故障转移。
 */
export class ByosAccountPool {
  private readonly accounts = new Map<string, AgentAccountRecord>();

  /** 注册或更新一个 BYOS 订阅账号记录（浅拷贝避免外部意外就地修改） */
  register(account: AgentAccountRecord): void {
    this.accounts.set(account.accountId, { ...account });
  }

  /** 从内存调度池移除指定 BYOS 账号记录 */
  unregister(accountId: string): boolean {
    return this.accounts.delete(accountId);
  }

  /** 读取单条 BYOS 账号快照（返回浅拷贝） */
  get(accountId: string): AgentAccountRecord | null {
    const current = this.accounts.get(accountId);
    return current ? { ...current } : null;
  }

  /** 按 `priority` 升序、`accountId` 字典序返回已注册的 BYOS 账号列表（可选按 `agentId` 过滤） */
  list(agentId?: AgentId): AgentAccountRecord[] {
    const items: AgentAccountRecord[] = [];
    for (const acc of this.accounts.values()) {
      if (agentId && acc.agentId !== agentId) continue;
      items.push({ ...acc });
    }
    items.sort((a, b) => a.priority - b.priority || a.accountId.localeCompare(b.accountId));
    return items;
  }

  /** 将指定账号标记为限流冷却态，直至 `cooldownUntilIso` 之后才恢复调度资格 */
  markRateLimited(
    accountId: string,
    cooldownUntilIso: string,
    nowIso = new Date().toISOString(),
  ): AgentAccountRecord | null {
    const current = this.accounts.get(accountId);
    if (!current) return null;
    const updated: AgentAccountRecord = {
      ...current,
      status: "cooldown",
      cooldownUntil: cooldownUntilIso,
      updatedAt: nowIso,
    };
    this.accounts.set(accountId, updated);
    return { ...updated };
  }

  /**
   * 为目标 `agentId` 选择本轮执行账号：
   * 1. 过滤掉 `disabled`、`auth_expired` 以及尚未解除冷却（`cooldownUntil > now`）的账号；
   * 2. 若 `preferredAccountId` 在健康候选集中，优先粘性复用以保留原生会话缓存；
   * 3. 否则按 `priority` 升序、`accountId` 字典序确定性选取首个可用账号。
   */
  selectAccount(
    agentId: AgentId,
    preferredAccountId: string | null,
    nowIso = new Date().toISOString(),
  ): AgentAccountRecord | null {
    const nowMs = Date.parse(nowIso);
    const eligible: AgentAccountRecord[] = [];

    for (const acc of this.accounts.values()) {
      if (acc.agentId !== agentId) continue;
      if (acc.status === "disabled" || acc.status === "auth_expired") continue;
      if (acc.status === "cooldown" && acc.cooldownUntil && Date.parse(acc.cooldownUntil) > nowMs) {
        continue;
      }
      eligible.push(acc);
    }

    if (eligible.length === 0) {
      return null;
    }

    if (preferredAccountId) {
      const sticky = eligible.find((a) => a.accountId === preferredAccountId);
      if (sticky) return sticky;
    }

    eligible.sort((a, b) => a.priority - b.priority || a.accountId.localeCompare(b.accountId));
    return eligible[0] ?? null;
  }
}
