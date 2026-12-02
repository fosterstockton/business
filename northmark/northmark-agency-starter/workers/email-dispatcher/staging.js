import { dispatchStagingOutbox } from "./index.js";

export default {
  async scheduled(_event, env, context) {
    context.waitUntil(dispatchStagingOutbox(env));
  }
};
