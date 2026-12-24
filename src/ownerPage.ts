// The Owner page, rendered on the server as plain HTML with no script or style.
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

const row = (shortLink: StoredLink, publicHost: string) => {
  const url = `https://${publicHost}/${shortLink.shortCode}`;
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

export function renderOwnerPage(shortLinks: StoredLink[], publicHost: string): string {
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
${list}
</body>
</html>
`;
}
