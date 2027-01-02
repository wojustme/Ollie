import React, { useImperativeHandle, useEffect, type Ref, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../ipc/commands";
import { pickedTarget, prototypeStatus, PROTOTYPE_VIEWPORTS, type PickedElement, type PrototypeDevice } from "./model";

const MAX_CAPTURE_PIXELS = 2200 * 1560;

function frameUrl(): string {
  return isTauriRuntime()
    ? convertFileSrc("frame", "ollie-prototype")
    : new URL("/prototype-frame.html", window.location.href).href;
}

function constrainFrameNavigation(url: string) {
  // The embedder's frame-src also constrains child self-navigation. The frame's
  // own response policy blocks resources; neither policy alone is sufficient.
  if (document.getElementById("ollie-prototype-frame-policy")) return;
  const meta = document.createElement("meta");
  meta.id = "ollie-prototype-frame-policy";
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = `frame-src ${url};`;
  document.head.append(meta);
}

export type FrameHandle = {
  capture(): Promise<string>;
  removePick(index: number): void;
};

export type PrototypeFrameProps = {
  handle?: Ref<FrameHandle>;
  picking?: boolean;
  selected?: boolean;
  onPick?: (selector: string | null, detail?: PickedElement | null) => void;
  onPickMulti?: (items: PickedElement[], done: boolean) => void;
  onIssue?: (issue: string | null) => void;
  zoom?: boolean;
  html: string;
  device: PrototypeDevice;
  title: string;
  zh: boolean;
};

function parseMultiPick(raw: unknown): PickedElement[] {
  if (!Array.isArray(raw)) return [];
  const items: PickedElement[] = [];
  for (const entry of raw) {
    if (items.length >= 5) break;
    const valid = pickedTarget(entry);
    if (valid && !items.some(existing => existing.selector === valid.selector)) items.push(valid);
  }
  return items;
}

export const PrototypeFrame = React.memo(function PrototypeFrame({
  html, device, title, zh, onPick, onPickMulti, onIssue, picking, selected, handle, zoom,
}: PrototypeFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const channel = useRef<MessagePort | null>(null);
  const capture = useRef<{ request: string; resolve: (png: string) => void; reject: () => void } | null>(null);
  const pickingNow = useRef(false);
  const pick = useRef(onPick);
  pick.current = onPick;
  const pickMulti = useRef(onPickMulti);
  pickMulti.current = onPickMulti;
  const issueCb = useRef(onIssue);
  issueCb.current = onIssue;
  const didRender = useRef(false);
  const [url] = useState(() => {
    const url = frameUrl();
    constrainFrameNavigation(url);
    return url;
  });
  const [session] = useState(() => crypto.randomUUID());
  const [width, setWidth] = useState(0);
  const [rendered, setRendered] = useState(false);
  const [issue, setIssue] = useState("");
  const viewport = PROTOTYPE_VIEWPORTS[device];
  const scale = zoom ? 1 : Math.min(1, (width || viewport.width) / viewport.width);

  const initialize = () => {
    if (channel.current || !frame.current?.contentWindow) return;
    const { port1, port2 } = new MessageChannel();
    channel.current = port1;
    port1.onmessage = ({ data }) => {
      if (port1 !== channel.current) return;
      if (data?.type === "pixels") {
        const pending = capture.current;
        if (!pending || data.request !== pending.request) return;
        const cssWidth = frame.current!.offsetWidth;
        const cssHeight = frame.current!.offsetHeight;
        const pixelWidth = typeof data.width === "number" ? data.width : cssWidth;
        const pixelHeight = typeof data.height === "number" ? data.height : cssHeight;
        const scaleX = cssWidth > 0 ? pixelWidth / cssWidth : 0;
        const scaleY = cssHeight > 0 ? pixelHeight / cssHeight : 0;
        const validDims =
          Number.isInteger(pixelWidth) && Number.isInteger(pixelHeight) &&
          pixelWidth > 0 && pixelHeight > 0 &&
          pixelWidth * pixelHeight <= MAX_CAPTURE_PIXELS &&
          scaleX >= 1 && scaleX <= 2 && scaleY >= 1 && scaleY <= 2 &&
          Math.abs(scaleX - scaleY) < 0.02;
        if (!validDims || !(data.pixels instanceof ArrayBuffer) || data.pixels.byteLength !== pixelWidth * pixelHeight * 4) {
          pending.reject();
          return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(data.pixels), pixelWidth, pixelHeight), 0, 0);
        pending.resolve(canvas.toDataURL("image/png").split(",")[1]!);
        return;
      }
      if (!pickingNow.current) return;
      if (data?.type === "picked") {
        pickingNow.current = false;
        const detail = pickedTarget(data);
        if (pick.current) pick.current(detail?.selector ?? null, detail);
        else if (detail) pickMulti.current?.([detail], true);
        return;
      }
      if (data?.type === "picked-multi") {
        const items = parseMultiPick(data.items);
        if (pickMulti.current) pickMulti.current(items, false);
        else {
          const last = items.at(-1) ?? null;
          pick.current?.(last?.selector ?? null, last);
        }
        return;
      }
      if (data?.type === "picked-done") {
        pickingNow.current = false;
        const items = parseMultiPick(data.items);
        if (pickMulti.current) pickMulti.current(items, true);
        else {
          const first = items[0] ?? null;
          pick.current?.(first?.selector ?? null, first);
        }
        return;
      }
      if (data?.type === "cancel") {
        pickingNow.current = false;
        pick.current?.(null, null);
      }
    };
    frame.current.contentWindow.postMessage({ type: "ollie-prototype-init", session, html }, "*", [port2]);
  };

  useImperativeHandle(handle, () => ({
    capture() {
      return new Promise<string>((resolve, reject) => {
        const request = crypto.randomUUID();
        const failure = new Error(zh ? "无法导出当前画面，请重置或导出 HTML。" : "Cannot capture this view. Try resetting or exporting HTML.");
        if (!rendered || !channel.current || capture.current) return reject(failure);
        const finish = () => { window.clearTimeout(timer); capture.current = null; };
        const timer = window.setTimeout(() => capture.current?.reject(), 8000);
        capture.current = {
          request, resolve: png => { finish(); resolve(png); }, reject: () => { finish(); reject(failure); },
        };
        channel.current.postMessage({ type: "capture", request });
      });
    },
    removePick(index: number) {
      channel.current?.postMessage({ type: "remove-pick", index });
    },
  }), [rendered, zh]);

  useEffect(() => () => {
    capture.current?.reject();
    channel.current?.close();
    channel.current = null;
  }, []);

  useEffect(() => {
    issueCb.current?.(issue || null);
  }, [issue]);

  useEffect(() => {
    pickingNow.current = !!picking;
    channel.current?.postMessage({ type: "pick", active: !!picking });
    if (!selected) channel.current?.postMessage({ type: "clear" });
  }, [picking, rendered, selected]);

  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const resize = new ResizeObserver(([entry]) => { if (entry) setWidth(Math.max(1, entry.contentRect.width)); });
    resize.observe(node);
    return () => resize.disconnect();
  }, []);

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === "ollie-prototype-ready") initialize();
      const status = prototypeStatus(event.data, session);
      if (!status) return;
      if (status.kind === "rendered") { didRender.current = true; setRendered(true); }
      else setIssue(status.message);
    };
    window.addEventListener("message", receive);
    const timer = window.setTimeout(() => {
      if (!didRender.current) setIssue(zh ? "预览未能就绪。可以重置演示，或将问题带回对话修复。" : "The preview did not become ready. Reset it or ask for a repair.");
    }, 8000);
    return () => { window.removeEventListener("message", receive); window.clearTimeout(timer); };
  }, [html, session, zh]);

  return (
    <div className="prototype-frame-wrap">
      {!rendered && !issue && <div className="prototype-loading" role="status">{zh ? "正在打开隔离预览…" : "Opening isolated preview…"}</div>}
      {issue && <div className="prototype-error" role="status">
        <strong>{zh ? "预览需要检查" : "Preview needs attention"}</strong>
        <span>{issue}</span>
      </div>}
      <div className={`prototype-viewport is-${device}`} ref={container}>
        <div className="prototype-frame-size" style={{ width: viewport.width * scale, height: viewport.height * scale }}>
          <iframe
            ref={frame}
            title={`${title} · ${zh ? "模拟交互预览" : "mock interactive preview"}`}
            src={url}
            sandbox="allow-scripts"
            allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'; autoplay 'none'; payment 'none'"
            referrerPolicy="no-referrer"
            onLoad={initialize}
            style={{ width: viewport.width, height: viewport.height, transform: `scale(${scale})` }}
          />
        </div>
      </div>
    </div>
  );
});
