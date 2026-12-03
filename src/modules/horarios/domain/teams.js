// Schedule teams (migration 015): a sede-week has one schedule per team, each with its own version, state and publication.
//   CAJEROS            the cashier team
//   CARGO:<CARGO>      any other cargo, as in the employee directory, trimmed and uppercased
//   SIN_CARGO          people without cargo
// The client sends the team; the backend never derives membership from the directory.
export const TEAM_CAJEROS = "CAJEROS";
export const TEAM_SIN_CARGO = "SIN_CARGO";
export const TEAM_KEY_MAX_LENGTH = 120;

const TEAM_KEY_RE = /^(CAJEROS|SIN_CARGO|CARGO:\S.*)$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** Inner whitespace collapsed, trimmed and uppercased: the form stored in the database (same as the frontend teamKeyFor). */
export const normalizeTeamKey = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toUpperCase();

export function isValidTeamKey(value) {
  return (
    typeof value === "string" &&
    value.length <= TEAM_KEY_MAX_LENGTH &&
    TEAM_KEY_RE.test(value) &&
    !CONTROL_CHARS_RE.test(value) &&
    value === value.trim()
  );
}

/** Human label of a team key for messages: 'CARGO:CARNICERO' -> 'CARNICERO'. */
export const teamLabel = (teamKey) => {
  if (teamKey === TEAM_CAJEROS) return "Cajeros";
  if (teamKey === TEAM_SIN_CARGO) return "Sin cargo";
  return String(teamKey ?? "").replace(/^CARGO:/, "");
};

/** The team key of a cargo as the directory spells it: null/blank -> SIN_CARGO. */
export const teamKeyForCargo = (cargo) => {
  const normalized = normalizeTeamKey(cargo);
  return normalized ? `CARGO:${normalized}` : TEAM_SIN_CARGO;
};

/** The meat counter team. Its cargo is spelled with and without the accent in the directory: both are ONE team. */
export const TEAM_MEAT = "CARGO:AUXILIAR DE CÁRNICOS";

const foldText = (text) => String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().toUpperCase();
const MEAT_FOLDED = foldText(TEAM_MEAT);

/**
 * The teams under the weekly team overtime control (10 h + approved requests): the cashiers and the meat counter.
 * Returns the canonical key (either spelling of the meat team maps to TEAM_MEAT) or null for any other team.
 */
export const overtimeTeamKey = (teamKey) => {
  if (teamKey === TEAM_CAJEROS) return TEAM_CAJEROS;
  return foldText(teamKey) === MEAT_FOLDED ? TEAM_MEAT : null;
};
