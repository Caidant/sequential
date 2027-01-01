import { deploymentId } from "@/sequential/config";
import type { DeploymentId } from "@/sequential/types";

/** the id of the deployment this code runs in. Vercel sets the variable by itself */
export function getDeploymentId(): DeploymentId {
    return deploymentId();
}
