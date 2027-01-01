/**
 * Every file that adds to a shared type with `declare module` or `declare global`.
 * Such an addition only counts in a program that contains the file, and the test
 * files are checked in several programs (tsconfig.tests.json). This file is in all
 * of them, so a part never depends on one of its tests importing the right module.
 *
 * Types only: nothing imports this file. apiTypecheckProjects.test.ts fails when
 * an addition is missing here.
 */
import '../extensions/gateway';
import '../middleware/agentAdmission';
import '../middleware/agentAuth';
import '../middleware/apiKeyAuth';
import '../middleware/apiSlotRouting';
import '../middleware/auth';
import '../middleware/helperAuth';
import '../middleware/officeAddinTechAuth';
import '../middleware/partnerApiAuth';
import '../middleware/tunnelHostDispatch';
import '../routes/agents/mtls';
import '../routes/agentWs';
import '../routes/auth/signOut';
import '../routes/clientAi/schemas';
import '../routes/partnerApi/audit';
import '../routes/portal/schemas';
import '../routes/topology/middleware';
import '../services/autopay/customerViews';
import '../services/remoteWsUpgrade';
import '../services/safeRequestLabel';
