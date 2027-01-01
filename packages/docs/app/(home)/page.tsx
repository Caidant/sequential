import type { ReactNode } from "react";
import Link from "next/link";
import { ServerCodeBlock } from "fumadocs-ui/components/codeblock.rsc";
import { docsRoute } from "@/lib/shared";
import { sections, source } from "@/lib/source";

// The features and the code on this page come from the docs, so that it changes with them:
// features are the `highlight` of a page, in the order of the sidebar.
function highlights() {
    // only of the framework, the other sections of the docs are their own packages
    const section = source
        .getPageTree()
        .children.find(node => node.type === "folder" && node.name === sections.sequential.title);
    if (section?.type !== "folder") {
        throw new Error("The docs of sequential are not in the page tree");
    }

    return section.children.flatMap(node => {
        const page = node.type === "page" ? source.getNodePage(node) : undefined;
        if (!page || !page.data.highlight) {
            return [];
        }
        return [{ url: page.url, ...page.data.highlight }];
    });
}

/** a part of a code block of a docs page. Fails the build if the docs no longer contain it */
async function example(slug: string, from: string, until: string) {
    const text = await source.getPage([slug])?.data.getText("raw");
    const start = text?.indexOf(from) ?? -1;
    const end = text?.indexOf(until, start) ?? -1;
    if (!text || start < 0 || end < 0) {
        throw new Error(`The example "${from}" of the start page is not in ${slug}.md anymore`);
    }

    // code blocks in lists are indented
    const indent = start - text.lastIndexOf("\n", start) - 1;
    return text
        .slice(start, end)
        .replace(new RegExp(`^ {${indent}}`, "gm"), "")
        .trim();
}

const forManagers = [
    {
        title: "Less to build and own",
        text: "Audit history, authorization, realtime updates and schema migrations come with the framework, instead of being four projects of your team.",
    },
    {
        title: "Infrastructure you already know",
        text: "It is a library in your Next.js app, running on Postgres, Redis and S3. Your data stays in your own infrastructure, with one database per tenant.",
    },
    {
        title: "Decisions stay reversible",
        text: "The events are the source of truth. A data model which turned out wrong is replaced by a new projection of the same history.",
    },
    {
        title: "Know the trade-off",
        text: "Event sourcing asks the team to model changes as events, and events only change in compatible ways. It pays off for apps with business data that lives for years, less so for a prototype.",
    },
];

const badDay = [
    {
        title: "An agent breaks a projection",
        text: "Wrong logic, a dropped field, a delete that matches too much. Data is missing or wrong in your app.",
    },
    {
        title: "The events are untouched",
        text: "A projection is only computed from events. Code which gets it wrong does not change what happened.",
    },
    {
        title: "git revert, and it is all back",
        text: "Revert the commit and deploy. The table is rebuilt from the full history, including everything that happened while the bug was live. Caught it before promoting? Just roll back the deployment.",
    },
];

function Section({ title, text, children }: { title: string; text: string; children: ReactNode }) {
    return (
        <section className="border-t py-16">
            <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
            <p className="mt-2 max-w-2xl text-fd-muted-foreground">{text}</p>
            <div className="mt-8">{children}</div>
        </section>
    );
}

const button = "rounded-full px-5 py-2.5 text-sm font-medium transition-colors";

export default async function HomePage() {
    const [schema, component] = await Promise.all([
        example("installation", "const itemAdded = defineEvent", "export const sq"),
        example("react", "function List()", "```"),
    ]);

    return (
        <main className="mx-auto w-full max-w-6xl px-6">
            <div className="py-20 text-center sm:py-28">
                <p className="text-sm font-medium text-fd-muted-foreground">
                    Event sourcing for TypeScript and Next.js, on Postgres
                </p>
                <h1 className="mx-auto mt-4 max-w-3xl text-balance text-4xl font-semibold tracking-tight sm:text-6xl">
                    Ship the product. The backend plumbing is done.
                </h1>
                <p className="mx-auto mt-6 max-w-2xl text-pretty text-lg text-fd-muted-foreground">
                    Describe what can happen in your app and what you want to read. Sequential gives
                    you the tables, the history, the permissions and a UI which updates live.
                </p>
                <div className="mt-10 flex flex-wrap justify-center gap-3">
                    <Link
                        href={`${docsRoute}/installation`}
                        className={`${button} bg-fd-primary text-fd-primary-foreground hover:bg-fd-primary/85`}>
                        Get started
                    </Link>
                    <Link href={docsRoute} className={`${button} border hover:bg-fd-accent`}>
                        Read the docs
                    </Link>
                </div>
                <p className="mt-6 text-sm text-fd-muted-foreground">
                    Need users, login and sessions?{" "}
                    <Link href={`${docsRoute}/auth`} className="underline">
                        See the Auth package
                    </Link>
                </p>
            </div>

            <Section
                title="This is the backend"
                text="Define an event and a table derived from it. Then read it in a component, typed end to end and live.">
                <div className="grid items-start gap-4 lg:grid-cols-2 [&>*]:min-w-0 [&_figure]:my-0">
                    <div>
                        <h3 className="mb-3 text-sm font-medium">1. Describe your data</h3>
                        <ServerCodeBlock
                            lang="ts"
                            code={schema}
                            codeblock={{ title: "sequential.ts" }}
                        />
                    </div>
                    <div>
                        <h3 className="mb-3 text-sm font-medium">2. Show it, live</h3>
                        <ServerCodeBlock
                            lang="tsx"
                            code={component}
                            codeblock={{ title: "list.tsx" }}
                        />
                    </div>
                </div>
            </Section>

            <Section
                title="Let AI write the code, without betting your data on it"
                text="In a classic app, one bad migration or UPDATE can destroy data for good. In Sequential there is no update or delete call: the worst a broken projection can do is hide data until you fix it.">
                <ol className="grid gap-4 md:grid-cols-3">
                    {badDay.map((step, index) => (
                        <li key={step.title} className="rounded-xl border bg-fd-card p-5">
                            <span className="text-sm text-fd-muted-foreground">{index + 1}</span>
                            <h3 className="mt-2 font-medium">{step.title}</h3>
                            <p className="mt-2 text-sm text-fd-muted-foreground">{step.text}</p>
                        </li>
                    ))}
                </ol>
                <p className="mt-4 text-xs text-fd-muted-foreground">
                    The deliberate exceptions are{" "}
                    <Link href={`${docsRoute}/gdpr`} className="underline">
                        GDPR deletion
                    </Link>{" "}
                    and the{" "}
                    <Link href={`${docsRoute}/files#unused-files`} className="underline">
                        cleanup of unused files
                    </Link>
                    . And as with any database, keep production credentials and backups out of an
                    agent&apos;s reach.
                </p>
            </Section>

            <Section
                title="What you don't have to build"
                text="The parts every serious app needs eventually, and which are expensive to add later.">
                <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {highlights().map(feature => (
                        <li key={feature.url}>
                            <Link
                                href={feature.url}
                                className="block h-full rounded-xl border bg-fd-card p-5 transition-colors hover:bg-fd-accent">
                                <h3 className="font-medium">{feature.title}</h3>
                                <p className="mt-2 text-sm text-fd-muted-foreground">
                                    {feature.text}
                                </p>
                            </Link>
                        </li>
                    ))}
                </ul>
            </Section>

            <Section
                title="For technical leads"
                text="What adopting it means for your team, including the part that isn't free.">
                <dl className="grid gap-x-12 gap-y-8 sm:grid-cols-2">
                    {forManagers.map(point => (
                        <div key={point.title}>
                            <dt className="font-medium">{point.title}</dt>
                            <dd className="mt-2 text-sm text-fd-muted-foreground">{point.text}</dd>
                        </div>
                    ))}
                </dl>
            </Section>

            <Section
                title="Ready for coding agents"
                text="The docs ship inside the npm package, so your agents read the documentation of the exact version you have installed. Every page is also served as markdown, with an llms.txt.">
                <div className="flex flex-wrap gap-3">
                    <Link
                        href={`${docsRoute}/installation#set-up-your-coding-agent`}
                        className={`${button} border hover:bg-fd-accent`}>
                        Set up your agent
                    </Link>
                    <Link
                        href={`${docsRoute}/how-it-works`}
                        className={`${button} border hover:bg-fd-accent`}>
                        How it works
                    </Link>
                </div>
            </Section>
        </main>
    );
}
