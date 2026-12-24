import React from "react";

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  description?: string;
  disabled?: boolean;
}

export const Switch: React.FC<SwitchProps> = ({
  checked,
  onChange,
  label,
  description,
  disabled = false,
}) => {
  return (
    <label className={`ui-switch-row${disabled ? " disabled" : ""}`}>
      <span className="ui-switch-copy">
        {label && <span className="ui-switch-label">{label}</span>}
        {description && <span className="ui-switch-desc">{description}</span>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={`ui-switch${checked ? " checked" : ""}`}
        onClick={() => !disabled && onChange(!checked)}
      >
        <span className="ui-switch-thumb" />
      </button>
    </label>
  );
};
