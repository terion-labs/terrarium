export function resolveBase(input = process.env.TERRARIUM_DOCS_BASE ?? "/terrarium/"): string {
  const raw = input.trim();
  if (!raw || raw === "/") {
    return "/";
  }
  if (raw.startsWith("//") || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    throw new Error("TERRARIUM_DOCS_BASE must be a root-relative path");
  }
  const withLeadingSlash = raw.startsWith("/") ? `/${raw.replace(/^\/+/, "")}` : `/${raw}`;
  return withLeadingSlash.endsWith("/") ? withLeadingSlash : `${withLeadingSlash}/`;
}

