import { uploadOnboardingFile } from "../../../_shared/onboarding-files.js";

export const onRequest = ({ request, env }) => uploadOnboardingFile(request, env);
