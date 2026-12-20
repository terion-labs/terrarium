export type PublicIdpProvider = "zitadel" | "logto";
export type EffectiveIdpProvider = PublicIdpProvider | "generic";

export const GENERIC_IDP_DEFAULT_GROUPS_CLAIM = "groups";
export const GENERIC_IDP_DEFAULT_SCOPES = "openid profile email";
export const ZITADEL_IDP_DEFAULT_GROUPS_CLAIM = GENERIC_IDP_DEFAULT_GROUPS_CLAIM;
export const ZITADEL_IDP_DEFAULT_SCOPES = GENERIC_IDP_DEFAULT_SCOPES;
export const LOGTO_IDP_DEFAULT_GROUPS_CLAIM = "roles";
export const LOGTO_IDP_DEFAULT_SCOPES = "openid profile email roles";
export const DEFAULT_LOCAL_IDP_OUTPUTS_PATH = "/etc/terrarium/zitadel-apps.json";
export const PUBLIC_IDP_PROVIDERS = ["zitadel", "logto"] as const satisfies readonly PublicIdpProvider[];

export type IdpProviderConfig = Record<string, unknown>;

type ProviderDefaults = {
  groupsClaim: string;
  scopes: string;
};

function nonEmptyConfigValue(config: IdpProviderConfig, key: string): string {
  const value = config[key];
  if (typeof value === "string") {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

export function normalizePublicIdpProvider(provider: string): PublicIdpProvider | "" {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "zitadel" || normalized === "logto") {
    return normalized;
  }
  return "";
}

export function validatePublicIdpProvider(provider: string): PublicIdpProvider {
  const normalized = normalizePublicIdpProvider(provider);
  if (!normalized) {
    throw new Error(`invalid IDP provider ${JSON.stringify(provider)}; expected one of: ${PUBLIC_IDP_PROVIDERS.join(", ")}`);
  }
  return normalized;
}

export function resolveEffectiveIdpProvider(mode: string, explicitProvider = ""): EffectiveIdpProvider {
  const provider = explicitProvider.trim().toLowerCase();
  if (provider && provider !== "generic") {
    return validatePublicIdpProvider(provider);
  }
  return mode.trim().toLowerCase() === "local" ? "zitadel" : "generic";
}

export function defaultIdpProviderValues(provider: EffectiveIdpProvider): ProviderDefaults {
  if (provider === "logto") {
    return { groupsClaim: LOGTO_IDP_DEFAULT_GROUPS_CLAIM, scopes: LOGTO_IDP_DEFAULT_SCOPES };
  }
  return { groupsClaim: GENERIC_IDP_DEFAULT_GROUPS_CLAIM, scopes: GENERIC_IDP_DEFAULT_SCOPES };
}

export function resolveOidcGroupsClaim(config: IdpProviderConfig, provider: EffectiveIdpProvider): string {
  return nonEmptyConfigValue(config, "terrarium_oidc_groups_claim") || defaultIdpProviderValues(provider).groupsClaim;
}

export function resolveOidcScopes(config: IdpProviderConfig, provider: EffectiveIdpProvider): string {
  return nonEmptyConfigValue(config, "terrarium_oidc_scopes") || defaultIdpProviderValues(provider).scopes;
}

export function resolveLxdOidcGroupsClaim(config: IdpProviderConfig, provider: EffectiveIdpProvider): string {
  return nonEmptyConfigValue(config, "terrarium_lxd_oidc_groups_claim") || resolveOidcGroupsClaim(config, provider);
}

export function resolveLxdOidcScopes(config: IdpProviderConfig, provider: EffectiveIdpProvider): string {
  return nonEmptyConfigValue(config, "terrarium_lxd_oidc_scopes") || resolveOidcScopes(config, provider);
}

export function resolveLocalIdpOutputsPath(config: IdpProviderConfig): string {
  return (
    nonEmptyConfigValue(config, "terrarium_local_idp_outputs_path") ||
    (nonEmptyConfigValue(config, "terrarium_idp_provider").toLowerCase() === "logto" ? "/etc/terrarium/idp-apps.json" : nonEmptyConfigValue(config, "terrarium_zitadel_outputs_path")) ||
    DEFAULT_LOCAL_IDP_OUTPUTS_PATH
  );
}

export function resolveLocalOidcIssuer(authDomain: string, provider: EffectiveIdpProvider): string {
  const domain = authDomain.trim().replace(/\/+$/, "");
  if (!domain) {
    return "";
  }
  const rootIssuer = `https://${domain}`;
  return provider === "logto" ? `${rootIssuer}/oidc` : rootIssuer;
}

const mappings = {
  oidcGroupsClaim: "terrarium_oidc_groups_claim",
  oidcScopes: "terrarium_oidc_scopes",
  lxdOidcGroupsClaim: "terrarium_lxd_oidc_groups_claim",
  lxdOidcScopes: "terrarium_lxd_oidc_scopes",
  localIdpOutputsPath: "terrarium_local_idp_outputs_path"
};

type Overrides = Partial<Record<keyof typeof mappings, string>>;

/** Older playbooks saved the resolved values. Preserve non-default values, and
 * remember explicit choices even when they equal the current provider default. */
export function setProviderOverrides(config: IdpProviderConfig, options: Overrides) {
  const previous = resolveEffectiveIdpProvider(String(config.terrarium_idp_mode ?? "oidc"), String(config.terrarium_idp_provider ?? ""));
  const defaults = defaultIdpProviderValues(previous);
  const oldDefaults: Required<Overrides> = {
    oidcGroupsClaim: defaults.groupsClaim,
    oidcScopes: defaults.scopes,
    lxdOidcGroupsClaim: resolveOidcGroupsClaim(config, previous),
    lxdOidcScopes: resolveOidcScopes(config, previous),
    localIdpOutputsPath: previous === "logto" ? "/etc/terrarium/idp-apps.json" : DEFAULT_LOCAL_IDP_OUTPUTS_PATH
  };
  const saved = config.terrarium_idp_overrides;
  const explicit: Overrides = {};
  for (const name of Object.keys(mappings) as (keyof Overrides)[]) {
    const key = mappings[name];
    const value = nonEmptyConfigValue(config, key);
    const legacy = value && value !== oldDefaults[name] ? value : "";
    const stored = saved && typeof saved === "object" ? nonEmptyConfigValue(saved as IdpProviderConfig, name) : legacy;
    const override = options[name] ?? stored;
    if (override) config[key] = explicit[name] = override;
    else delete config[key];
  }
  config.terrarium_idp_overrides = explicit;
  if (config.terrarium_zitadel_outputs_path === "/etc/terrarium/idp-apps.json") delete config.terrarium_zitadel_outputs_path;
}
