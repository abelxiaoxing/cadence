declare module "highlight.js/lib/core" {
  import type { HLJSApi } from "highlight.js";

  export interface HljsCoreApi extends HLJSApi {
    newInstance(): HljsCoreApi;
  }

  const hljs: HljsCoreApi;
  export default hljs;
}
