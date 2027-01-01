// the same app before and after `authUserHistory` was part of the schema
import { newSequential } from "@caidant/sequential";
import { auth } from "./sequential";

const config = (id: string) => ({
    database: { url: process.env.DATABASE_URL },
    auth: { jwtSecret: process.env.JWT_SECRET },
    deployments: { id },
});

export const sqBefore = newSequential(
    [...auth.events],
    auth.projections.filter(projection => projection.name !== "authUserHistory"),
    [],
    config("before-user-history")
);

export const sqAfter = newSequential(
    [...auth.events],
    [...auth.projections],
    [],
    config("with-user-history")
);
