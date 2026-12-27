// The app's own paths, in one place: the app routes on them, its pages point to them, and
// telemetry names a request after them.
import { isShortCode } from "./shortCode.ts";

export const HEALTH_PATH = "/health";
export const CSP_REPORT_PATH = "/csp-report";
export const ROBOTS_PATH = "/robots.txt";
export const OWNER_PAGE_PATH = "/owner";
export const OWNER_SHORT_LINKS_PATH = `${OWNER_PAGE_PATH}/links`;
export const COPY_SCRIPT_PATH = `${OWNER_PAGE_PATH}/copy.js`;

/** Where the Owner confirms deleting this Short link, and where confirming posts to. */
export const deletePath = (shortCode: string) => `${OWNER_SHORT_LINKS_PATH}/${shortCode}/delete`;

/** The Short code a delete path is for; undefined for any other path. */
export const shortCodeToDelete = (path: string) => {
  const shortCode = path.slice(`${OWNER_SHORT_LINKS_PATH}/`.length, -"/delete".length);
  return isShortCode(shortCode) && path === deletePath(shortCode) ? shortCode : undefined;
};
