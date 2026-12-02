import { downloadOnboardingFile } from "../../../_shared/onboarding-files.js";

export const onRequest = ({ request, env, params }) =>
  downloadOnboardingFile(request, env, params.id);
