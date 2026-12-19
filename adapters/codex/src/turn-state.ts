/** Never coerce nullish IDs into strings that could become real timeline keys. */
export function validTurnId(id: unknown): id is string {
  return typeof id === "string" && !!id.trim() && id !== "undefined" && id !== "null";
}

export function inactive(status: any) {
  const type = status?.type ?? status;
  return type === "idle" || type === "notLoaded";
}

/** Only unambiguous server refusals permit another write. */
export function rejectedSteer(err: unknown) {
  return err instanceof Error && /^(no active turn(?: to steer)?|turn not found)\.?$/i.test(err.message.trim());
}
