import type { ReactNode } from "react";

/** The frame every page sits in: one width, so they all start at the same left edge. */
export function Page({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-[1240px] px-4 py-5 sm:px-5 sm:py-6 lg:px-8 lg:py-10">{children}</div>;
}

/** The size of a page's title, for the pool page too, whose title sits in a row of its own. */
export const pageTitle = "text-[20px] font-semibold leading-tight tracking-[-0.02em] text-ink sm:text-[22px]";

/** The top of a page: its title, and beside it what acts on the whole page. */
export function PageTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-3 flex min-h-9 items-center gap-2.5 sm:mb-4">
      <h1 className={pageTitle}>{title}</h1>
      {children}
    </div>
  );
}
