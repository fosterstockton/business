import { handleOnboarding } from "../../_shared/onboarding.js";

export const onRequest = ({ request, env }) => handleOnboarding(request, env);
