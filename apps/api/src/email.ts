import { createAuthEmailSender } from "./email-sender.js";
import { smtpConfig } from "./env.js";

export {
  AuthEmailDeliveryError,
  AuthEmailUnavailableError,
} from "./email-sender.js";

export const sendAuthEmail = createAuthEmailSender(smtpConfig);
