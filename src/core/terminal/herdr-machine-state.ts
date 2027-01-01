/** The states of `hc machine ls`. */
export const HERDR_MACHINE_STATES = ['connected', 'connecting', 'needs_login', 'unreachable'] as const;
export type HerdrMachineState = (typeof HERDR_MACHINE_STATES)[number];

/** A machine name of hc. It has no space or shell character, so a printed command or a path can hold it. */
export const HC_MACHINE_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
