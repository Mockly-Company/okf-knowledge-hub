import type * as React from "react";

export interface PageHeaderProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  titleId?: string;
  level?: 1 | 2;
}

export function PageHeader({
  title,
  description,
  actions,
  titleId,
  level = 1,
}: PageHeaderProps) {
  const Heading = level === 1 ? "h1" : "h2";
  return (
    <header className="flex items-start justify-between gap-[var(--space-4)]">
      <div className="min-w-0">
        <Heading
          id={titleId}
          className={level === 1
            ? "m-0 text-[length:var(--font-h1-size)] leading-[var(--font-h1-line)] font-[number:var(--font-weight-page-title)] text-[var(--color-text-strong)]"
            : "m-0 text-[length:var(--font-section-size)] leading-[var(--font-section-line)] font-[number:var(--font-weight-section-title)] text-[var(--color-text-strong)]"}
        >
          {title}
        </Heading>
        {description ? (
          <p className="mt-[var(--space-2)] font-[number:var(--font-weight-description)] text-[var(--color-text-muted)]">
            {description}
          </p>
        ) : null}
      </div>
      {actions ? (
        <div className="flex gap-[var(--space-2)]">{actions}</div>
      ) : null}
    </header>
  );
}
