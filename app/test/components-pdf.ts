/** Stands in for the server and the browser features the PDF dialogs need. Call in `beforeEach`. */
import { vi } from "vitest";

export type PdfRequest = { url: string; form: FormData; html: Document };

export function stubPdfServer(
  answer: (request: PdfRequest) => Response | Promise<Response> = () =>
    Response.json({ downloadUrl: "/download/attachment/1", filename: "O-105.pdf" }),
  file: () => Response = () => new Response("%PDF"),
) {
  const requests: PdfRequest[] = [];
  const downloads: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return file();
      const form = init.body as FormData;
      const html = new DOMParser().parseFromString(String(form.get("htmlContent")), "text/html");
      html.querySelectorAll("style").forEach((style) => style.remove());
      const request = { url, form, html };
      requests.push(request);
      return answer(request);
    }),
  );
  // Neither images nor canvases work in happy-dom. A URL with "broken" fails to load.
  vi.stubGlobal(
    "Image",
    class {
      onload?: () => void;
      onerror?: () => void;
      set src(url: string) {
        queueMicrotask(() => (url.includes("broken") ? this.onerror?.() : this.onload?.()));
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AAAA");
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  return { requests, downloads };
}
