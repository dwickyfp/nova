import { runtimeSetting } from "@/lib/runtime-config";

export const MAPCN_ENABLED =
  runtimeSetting("studioMapcnEnabled", import.meta.env.VITE_STUDIO_MAPCN_ENABLED) !== "false";
