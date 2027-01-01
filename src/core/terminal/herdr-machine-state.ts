/** The states of `hc machine ls`. */
export const HERDR_MACHINE_STATES = ['connected', 'connecting', 'needs_login', 'unreachable'] as const;
export type HerdrMachineState = (typeof HERDR_MACHINE_STATES)[number];
