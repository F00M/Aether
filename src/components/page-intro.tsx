import type { ReactNode } from "react";

/** The top of a page: its title, nothing else. The product below speaks for itself. */
export function PageIntro({ title }: { title: ReactNode }) {
  return (
    <section className="mb-5 sm:mb-7">
      <h1 className="text-[26px] leading-[1.1] tracking-[-0.03em] sm:text-[30px]">{title}</h1>
    </section>
  );
}
