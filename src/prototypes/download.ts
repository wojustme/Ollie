import type { PrototypeRevision } from "../ipc/generated";
import { prototypeDownloadName, slugifyPrototypeTitle } from "./model";
import template from "./standalone.html?raw";
import runner from "../../public/prototype-frame.html?raw";
import policy from "./policy.json";

export { prototypeDownloadName, slugifyPrototypeTitle };

function encode(text: string) {
  let value = "";
  for (const byte of new TextEncoder().encode(text)) value += String.fromCharCode(byte);
  return btoa(value);
}

export function downloadPrototype(item: PrototypeRevision, png?: string) {
  const secured = runner.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${policy.csp}">`);
  const blob = png ? new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))], { type: "image/png" })
    : new Blob([template.replace("__RUNNER__", encode(secured)).replace("__DOCUMENT__", encode(item.html))],
      { type: "text/html;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = prototypeDownloadName(item.summary.title, item.summary.version, !!png);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  return true;
}
