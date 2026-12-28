import { useState } from "react";
import { Search } from "lucide-react";
import { useI18n } from "../../../i18n";
import type { LlmModel } from "../../../ipc/llm";

export function ModelPicker({ models, selected, toggle, limit, single = false }: {
  models: LlmModel[];
  selected: string[];
  toggle: (model: LlmModel) => void;
  limit: number;
  single?: boolean;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [query, setQuery] = useState("");
  const matches = models.filter(model =>
    [model.id, model.name].some(text => text.toLowerCase().includes(query.trim().toLowerCase())));
  return (
    <div className="llm-picker">
      <label className="llm-search">
        <Search size={14} />
        <input autoFocus value={query} aria-label={zh ? "搜索模型" : "Find a model"}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
          placeholder={zh ? "搜索模型名称或 ID" : "Find by name or model ID"} />
      </label>
      <div className={single ? "llm-results compact" : "llm-results"}>
        {matches.map(model => {
          const checked = selected.includes(model.id);
          return <label key={model.id} title={model.id}>
            <input type={single ? "radio" : "checkbox"} name={single ? "probe" : undefined}
              checked={checked} disabled={!single && !checked && selected.length >= limit}
              onChange={() => toggle(model)} />
            <span>{model.name}{model.id !== model.name && <small>{model.id}</small>}</span>
          </label>;
        })}
        {!matches.length && <div className="field-hint">{zh ? "未找到匹配的模型" : "No matching models"}</div>}
      </div>
      {!single && <span className="field-hint">{zh
        ? `已选 ${selected.length} 个，最多可添加 ${limit} 个。已配置的模型已隐藏。`
        : `${selected.length} selected. Add up to ${limit}. Existing models are hidden.`}</span>}
    </div>
  );
}
