// The Owner page, rendered on the server as plain HTML with no inline script or style.
// Every value that came from outside is encoded for its context (SR3).
import type { StoredLink } from "./linkStore.ts";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Encodes text for HTML element content and for quoted attribute values alike. */
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

const isWebUrl = (text: string) => {
  const protocol = URL.parse(text)?.protocol;
  return protocol === "https:" || protocol === "http:";
};

const anchor = (href: string, extra = "") => `<a href="${escapeHtml(href)}"${extra}>${escapeHtml(href)}</a>`;

const shortLinkUrl = (shortCode: string, publicHost: string) => `https://${publicHost}/${shortCode}`;

const row = (shortLink: StoredLink, publicHost: string) => {
  const url = shortLinkUrl(shortLink.shortCode, publicHost);
  const destination = shortLink.destination ?? "";
  // Only an http or https Destination becomes a link, so nothing else can run from an href.
  const destinationCell = isWebUrl(destination) ? anchor(destination, ' rel="noreferrer noopener"') : escapeHtml(destination);
  const created = shortLink.createdAt.toISOString();
  return `<tr data-short-code="${escapeHtml(shortLink.shortCode)}">
<td>${anchor(url)}</td>
<td>${destinationCell}</td>
<td><time datetime="${created}">${created.slice(0, 10)}</time></td>
<td>${escapeHtml(String(shortLink.clickTotal))}</td>
</tr>`;
};

/** The copy button's script, served from the Owner page's own path so the policy needs no inline script. */
export const COPY_SCRIPT = `document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("button[data-copy]") : null;
  if (!button) return;
  navigator.clipboard.writeText(button.dataset.copy).then(
    () => { button.textContent = "Copied"; },
    () => { button.textContent = "Select the Short link and copy it"; },
  );
});
`;
export const COPY_SCRIPT_PATH = "/owner/copy.js";

export interface OwnerPageView {
  shortLinks: StoredLink[];
  publicHost: string;
  /** The anti-CSRF token the create form carries. */
  csrfToken: string;
  /** The Short code just created, to show with its copy button. */
  created?: string;
  /** Why the last create didn't work, and the Destination the Owner sent, to fix or retry. */
  problem?: CreateProblem;
}

export interface CreateProblem {
  reason: string;
  destination: string;
}

const createdPanel = (shortCode: string, publicHost: string) => {
  const url = escapeHtml(shortLinkUrl(shortCode, publicHost));
  return `<output id="created">
<p>Your new Short link:</p>
<input type="text" readonly value="${url}" aria-label="New Short link">
<button type="button" data-copy="${url}">Copy</button>
</output>`;
};

const createForm = (csrfToken: string, problem?: CreateProblem) => `<form method="post" action="/owner/links">
${problem ? `<p role="alert">${escapeHtml(problem.reason)}</p>\n` : ""}
<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
<label for="destination">Destination</label>
<input type="url" id="destination" name="destination" required maxlength="2048"${problem ? ` value="${escapeHtml(problem.destination)}"` : ""}>
<button type="submit">Shorten</button>
</form>`;

export function renderOwnerPage({ shortLinks, publicHost, csrfToken, created, problem }: OwnerPageView): string {
  const list =
    shortLinks.length === 0
      ? "<p>No Short links yet.</p>"
      : `<table>
<thead><tr><th>Short link</th><th>Destination</th><th>Created</th><th>Click total</th></tr></thead>
<tbody>
${shortLinks.map((shortLink) => row(shortLink, publicHost)).join("\n")}
</tbody>
</table>`;
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Your Short links</title></head>
<body>
<h1>Your Short links</h1>
${created !== undefined ? createdPanel(created, publicHost) + "\n" : ""}${createForm(csrfToken, problem)}
${list}
<script src="${COPY_SCRIPT_PATH}"></script>
</body>
</html>
`;
}
