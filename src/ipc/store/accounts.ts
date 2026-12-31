import type {
  CreateAccountInput
} from "../types";
import type { StoreContext } from './ports';
import { errorMessage, upsertById } from './shared';

/** Per-store accounts state and effects; no import of the public store singleton. */
export function createAccounts(ctx: Pick<StoreContext, "api" | "pushToast" | "setState">) {

  return {
    actions: {
      async createAccount(input: CreateAccountInput) {
        try {
          const acc = await ctx.api.createAccount(input);
          ctx.setState((prev) => ({
            ...prev,
            accounts: upsertById(prev.accounts, acc, (a) => a.accountId, false),
          }));
        } catch (err) {
          ctx.pushToast(`Create account failed: ${errorMessage(err)}`, "error");
        }
      },

      async updateAccount(
        accountId: string,
        label?: string | null,
        priority?: number | null,
        enabled?: boolean | null
      ) {
        try {
          const acc = await ctx.api.updateAccount(accountId, label, priority, enabled);
          ctx.setState((prev) => ({
            ...prev,
            accounts: upsertById(prev.accounts, acc, (a) => a.accountId, false),
          }));
        } catch (err) {
          ctx.pushToast(`Update account failed: ${errorMessage(err)}`, "error");
        }
      },

      async clearAccountCooldown(accountId: string) {
        try {
          const acc = await ctx.api.clearAccountCooldown(accountId);
          ctx.setState((prev) => ({
            ...prev,
            accounts: upsertById(prev.accounts, acc, (a) => a.accountId, false),
          }));
        } catch (err) {
          ctx.pushToast(`Clear cooldown failed: ${errorMessage(err)}`, "error");
        }
      },

      async deleteAccount(accountId: string) {
        try {
          await ctx.api.deleteAccount(accountId);
          ctx.setState((prev) => ({
            ...prev,
            accounts: prev.accounts.filter((a) => a.accountId !== accountId),
          }));
        } catch (err) {
          ctx.pushToast(`Delete account failed: ${errorMessage(err)}`, "error");
        }
      },

      async launchAccountLogin(accountId: string) {
        try {
          await ctx.api.launchAccountLoginTerminal(accountId);
        } catch (err) {
          ctx.pushToast(`Launch login failed: ${errorMessage(err)}`, "error");
        }
      }
    },
  };
}
