// Tiny DOM helpers.

type Props = Record<string, unknown> & { class?: string; style?: string };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null,
  ...kids: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = String(v);
      else if (k === "style") el.setAttribute("style", String(v));
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
      else if (k in el) (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of kids) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function label(text: string, right?: Node | null): HTMLElement {
  return h("div", { class: "label" }, h("span", null, text), right ?? null);
}

export function seg<T extends string>(options: [T, string][], value: T, onChange: (v: T) => void,
                                      disabled: T[] = []): HTMLElement {
  const wrap = h("div", { class: "seg" });
  for (const [v, text] of options) {
    wrap.append(h("button", {
      class: v === value ? "on" : "", disabled: disabled.includes(v),
      onclick: () => {
        for (const b of wrap.children) b.classList.remove("on");
        wrap.children[options.findIndex((o) => o[0] === v)].classList.add("on");
        onChange(v);
      },
    }, text));
  }
  return wrap;
}

let toastTimer = 0;
export function toast(msg: string) {
  let t = document.querySelector<HTMLElement>(".toast");
  if (!t) { t = h("div", { class: "toast" }); document.body.append(t); }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t!.classList.remove("show"), 2200);
}

// When hosted as a claude.ai artifact, files go through the page's "downloads" capability
// (allowlisted types only, so models travel as .zip). Elsewhere (Electron, any browser): <a download>.
type Saver = { save(r: { filename: string; data: Blob | string }): Promise<unknown> };
let saverPromise: Promise<Saver | null> | null = null;
function hostedSaver(): Promise<Saver | null> {
  const c = (window as unknown as { claude?: { use(n: string): Promise<unknown> } }).claude;
  if (!c?.use) return Promise.resolve(null);
  saverPromise ??= c.use("downloads").then((d) => (d as Saver | null) ?? null).catch(() => null);
  return saverPromise;
}
const HOSTED_OK = /\.(json|txt|md|csv|zip|png|svg|html)$/i;

export async function download(parts: BlobPart[], mime: string, filename: string): Promise<boolean> {
  const blob = new Blob(parts, { type: mime });
  const saver = await hostedSaver();
  if (saver) {
    let data: Blob = blob;
    let name = filename;
    if (!HOSTED_OK.test(filename)) {
      const { zipFiles } = await import("../export/zip");
      data = await zipFiles([{ name: filename, data: new Uint8Array(await blob.arrayBuffer()) }]);
      name = filename + ".zip";
    }
    try {
      await saver.save({ filename: name, data });
      return true;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code === "declined") return false;
      toast("Save failed: " + ((e as Error)?.message ?? code));
      return false;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return true;
}

export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const inp = h("input", { type: "file", accept, style: "display:none" });
    inp.addEventListener("change", () => resolve(inp.files?.[0] ?? null));
    document.body.append(inp);
    inp.click();
    setTimeout(() => inp.remove(), 60000);
  });
}

export const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
