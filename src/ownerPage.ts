// The Owner page, rendered on the server as plain HTML with no inline script or style.
// Every value that came from outside is encoded for its context (SR3).
import type { StoredLink } from "./linkStore.ts";
import { isShortCode } from "./shortCode.ts";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Encodes text for HTML element content and for quoted attribute values alike. */
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

const isWebUrl = (text: string) => {
  const protocol = URL.parse(text)?.protocol;
  return protocol === "https:" || protocol === "http:";
};

const anchor = (href: string, extra = "") => `<a href="${escapeHtml(href)}"${extra}>${escapeHtml(href)}</a>`;

const shortLinkUrl = (shortCode: string, publicHost: string) => `https://${publicHost}/${shortCode}`;

// The platform's own sign-out: it ends the sign-in session and shows its own signed-out page. Going
// back to the Owner page instead would start signing in again at once.
const SIGN_OUT = "/.auth/logout";

/** Where the Owner confirms deleting this Short link, and where confirming posts to. */
const deletePath = (shortCode: string) => `/owner/links/${shortCode}/delete`;
const DELETE_PATH = /^\/owner\/links\/([^/]+)\/delete$/;

/** The Short code a delete path is for; undefined for any other path. */
export const shortCodeToDelete = (path: string) => {
  const shortCode = DELETE_PATH.exec(path)?.[1];
  return shortCode !== undefined && isShortCode(shortCode) ? shortCode : undefined;
};

const csrfField = (csrfToken: string) => `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;

// Only an http or https Destination becomes a link, so nothing else can run from an href.
const destinationHtml = (destination: string) =>
  isWebUrl(destination) ? anchor(destination, ' rel="noreferrer noopener"') : escapeHtml(destination);

const row = (shortLink: StoredLink, publicHost: string) => {
  const url = shortLinkUrl(shortLink.shortCode, publicHost);
  const created = shortLink.createdAt.toISOString();
  return `<tr data-short-code="${escapeHtml(shortLink.shortCode)}">
<td>${anchor(url)}</td>
<td>${destinationHtml(shortLink.destination ?? "")}</td>
<td><time datetime="${created}">${created.slice(0, 10)}</time></td>
<td>${escapeHtml(String(shortLink.clickTotal))}</td>
<td><a href="${escapeHtml(deletePath(shortLink.shortCode))}" aria-label="Delete ${escapeHtml(url)}">Delete</a></td>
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
${csrfField(csrfToken)}
<label for="destination">Destination</label>
<input type="url" id="destination" name="destination" required maxlength="2048"${problem ? ` value="${escapeHtml(problem.destination)}"` : ""}>
<button type="submit">Shorten</button>
</form>`;

export interface DeletePageView {
  shortCode: string;
  /** Left out when showing that a delete failed: storage may not be there to read it from. */
  destination?: string;
  publicHost: string;
  /** The anti-CSRF token the confirming form carries. */
  csrfToken: string;
  /** Why the last try to delete it didn't work. */
  problem?: string;
}

/** The page that asks the Owner to confirm deleting a Short link. */
export const renderDeletePage = ({ shortCode, destination, publicHost, csrfToken, problem }: DeletePageView) => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Delete this Short link?</title></head>
<body>
<h1>Delete this Short link?</h1>
${problem !== undefined ? `<p role="alert">${escapeHtml(problem)}</p>\n` : ""}<p>${escapeHtml(shortLinkUrl(shortCode, publicHost))}</p>
${destination !== undefined ? `<p>Destination: ${destinationHtml(destination)}</p>\n` : ""}<p>It stops working at once, and this can't be undone.</p>
<form method="post" action="${escapeHtml(deletePath(shortCode))}">
${csrfField(csrfToken)}
<button type="submit">Delete</button>
</form>
<p><a href="/owner">Keep it</a></p>
</body>
</html>
`;

export function renderOwnerPage({ shortLinks, publicHost, csrfToken, created, problem }: OwnerPageView): string {
  const list =
    shortLinks.length === 0
      ? "<p>No Short links yet.</p>"
      : `<table>
<thead><tr><th>Short link</th><th>Destination</th><th>Created</th><th>Click total</th><th>Delete</th></tr></thead>
<tbody>
${shortLinks.map((shortLink) => row(shortLink, publicHost)).join("\n")}
</tbody>
</table>`;
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Your Short links</title></head>
<body>
<h1>Your Short links</h1>
<p><a href="${SIGN_OUT}">Sign out</a></p>
${created !== undefined ? createdPanel(created, publicHost) + "\n" : ""}${createForm(csrfToken, problem)}
${list}
<script src="${COPY_SCRIPT_PATH}"></script>
</body>
</html>
`;
}
