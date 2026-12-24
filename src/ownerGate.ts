import type { IncomingHttpHeaders } from "node:http";

/** The Owner's identity, from configuration. */
export interface OwnerIdentity {
  objectId: string;
  tenantId: string;
}

export type GateDecision = "owner" | "refused" | "not_signed_in";

// The platform's built-in sign-in sets this header (base64 JSON of the principal's claims),
// and its ingress refuses client-supplied ones. That is the trust boundary (SR1): the app
// can only be reached through that ingress.
const PRINCIPAL_HEADER = "x-ms-client-principal";
const MAX_PRINCIPAL_LENGTH = 16 * 1024;

// Claim types carrying the object ID and tenant ID: the mapped URIs the platform uses by
// default, or the short names when claims mapping is off. If both forms appear they must agree.
const OBJECT_ID_CLAIMS = ["http://schemas.microsoft.com/identity/claims/objectidentifier", "oid"];
const TENANT_ID_CLAIMS = ["http://schemas.microsoft.com/identity/claims/tenantid", "tid"];

interface Claim {
  typ: string;
  val: string;
}

// Strict standard base64, padded. Node's decoder skips characters it doesn't know and stops
// at padding, so anything else (a second header joined on, junk) must be refused, not decoded.
const BASE64 = /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const parseClaims = (header: string): Claim[] | undefined => {
  if (header.length > MAX_PRINCIPAL_LENGTH || !BASE64.test(header)) return undefined;
  const bytes = Buffer.from(header, "base64");
  if (bytes.toString("base64") !== header) return undefined;
  try {
    const principal: unknown = JSON.parse(bytes.toString("utf8"));
    const claims = (principal as { claims?: unknown } | null)?.claims;
    if (!Array.isArray(claims)) return undefined;
    const valid = claims.filter(
      (claim): claim is Claim => typeof claim?.typ === "string" && typeof claim?.val === "string",
    );
    return valid.length === claims.length ? valid : undefined;
  } catch {
    return undefined;
  }
};

/** The one value the claims give for these claim types, or undefined if there is none or they disagree. */
const singleValue = (claims: Claim[], types: string[]) => {
  const values = new Set(claims.filter((claim) => types.includes(claim.typ)).map((claim) => claim.val.toLowerCase()));
  return values.size === 1 ? [...values][0] : undefined;
};

/** Decides whether a request comes from the Owner. IDs are compared ignoring letter case. Fails closed: anything unexpected is refused. */
export function checkOwner(headers: IncomingHttpHeaders, owner: OwnerIdentity): GateDecision {
  const header = headers[PRINCIPAL_HEADER];
  if (header === undefined) return "not_signed_in";
  if (typeof header !== "string") return "refused";
  const claims = parseClaims(header);
  if (!claims) return "refused";
  const objectId = singleValue(claims, OBJECT_ID_CLAIMS);
  const tenantId = singleValue(claims, TENANT_ID_CLAIMS);
  return objectId === owner.objectId.toLowerCase() && tenantId === owner.tenantId.toLowerCase()
    ? "owner"
    : "refused";
}
