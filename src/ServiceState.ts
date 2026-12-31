/**
 * Where a service stands between its creation and its announcement on the network.
 *
 * Kept in a module of its own, which imports nothing, so the Announcer and the Prober read it without loading CiaoService.
 * @private
 */
export const ServiceState = {
  UNANNOUNCED: "unannounced",
  PROBING: "probing",
  PROBED: "probed", // service was probed to be unique
  ANNOUNCING: "announcing", // service is in the process of being announced
  ANNOUNCED: "announced",
} as const;

export type ServiceState = typeof ServiceState[keyof typeof ServiceState];
