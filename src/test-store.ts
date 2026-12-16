/** Test fixture builder for the version 2 profiles.json store; plain-file teams need no keychain. */
export type FixtureTeam = {
  token?: string;
  id?: string;
  name?: string;
  role?: string;
  keyId?: string;
  keyName?: string;
  created?: string;
};

export type FixtureTeamEntry = {
  id: string;
  name: string;
  role: string;
  keyId: string;
  keyName: string;
  store: "file" | "keychain";
  created?: string;
  token?: string;
};

export function fixtureTeams(teams: Record<string, FixtureTeam>, store: "file" | "keychain" = "file") {
  const out: Record<string, FixtureTeamEntry> = {};
  for (const [slug, team] of Object.entries(teams)) {
    const entry: FixtureTeamEntry = {
      id: team.id ?? `org_${slug}`,
      name: team.name ?? slug,
      role: team.role ?? "developer",
      keyId: team.keyId ?? `key_${slug}`,
      keyName: team.keyName ?? `CLI on ${slug}`,
      store,
    };
    if (team.created !== undefined) entry.created = team.created;
    if (store === "file" && team.token !== undefined) entry.token = team.token;
    out[slug] = entry;
  }
  return out;
}

type FixtureProfile = {
  endpoint: string;
  kind?: "cloud";
  team?: string;
  store: "file" | "keychain";
  teams: Record<string, FixtureTeamEntry>;
};

export function profileFixture(
  apiUrl: string,
  teams: Record<string, FixtureTeam>,
  options: {
    profileName?: string;
    defaultTeam?: string;
    activeProfile?: string;
    kind?: "cloud" | null;
    store?: "file" | "keychain";
  } = {},
) {
  const store = options.store ?? "file";
  const name = options.profileName ?? "default";
  const teamEntries = fixtureTeams(teams, store);
  const slugs = Object.keys(teamEntries);
  const profile: FixtureProfile = {
    endpoint: apiUrl,
    team: options.defaultTeam ?? slugs[0],
    store,
    teams: teamEntries,
  };
  if (options.kind === undefined) profile.kind = "cloud";
  else if (options.kind !== null) profile.kind = options.kind;
  return {
    version: 2,
    activeProfile: options.activeProfile ?? name,
    profiles: { [name]: profile },
  };
}
