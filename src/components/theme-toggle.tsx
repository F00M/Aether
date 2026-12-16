"use client";

import { useSyncExternalStore, type CSSProperties } from "react";

import { THEME_KEY, type Theme } from "@/lib/theme";

const systemQuery = () => window.matchMedia("(prefers-color-scheme: dark)");
const systemTheme = (): Theme => (systemQuery().matches ? "dark" : "light");

function savedTheme(): Theme | null {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  if (root.dataset.theme === theme) return;
  // Every colour changes in the same frame; otherwise each control eases to its new colour at its
  // own pace and the page flickers through half-switched states.
  const pause = document.createElement("style");
  pause.textContent = "*,*::before,*::after{transition:none!important}";
  document.head.appendChild(pause);
  root.dataset.theme = theme;
  void window.getComputedStyle(document.body).color;
  window.setTimeout(() => pause.remove(), 1);
}

function chooseTheme(theme: Theme) {
  // A choice that matches the system setting is not kept, so the page goes back to following the
  // system (light by day, dark by night where the device switches on its own).
  try {
    if (theme === systemTheme()) localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage blocked: the choice lasts until the page is left.
  }
  applyTheme(theme);
}

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  const query = systemQuery();
  const onSystemChange = () => {
    if (!savedTheme()) applyTheme(systemTheme());
  };
  // A choice made in another tab applies here too.
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_KEY || event.key === null) applyTheme(savedTheme() ?? systemTheme());
  };
  query.addEventListener("change", onSystemChange);
  window.addEventListener("storage", onStorage);

  return () => {
    observer.disconnect();
    query.removeEventListener("change", onSystemChange);
    window.removeEventListener("storage", onStorage);
  };
}

const currentTheme = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
// The server cannot know the theme; the thumb and colours below come from CSS, so the markup it
// sends is right either way and only the pressed state waits for hydration.
const serverTheme = () => null;

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, currentTheme, serverTheme);

  return (
    <div
      role="group"
      aria-label="Theme"
      className="segmented grid h-9 w-[68px] shrink-0 rounded-xl border border-line bg-surface [--active:0] dark:[--active:1]"
      style={{ "--segments": 2 } as CSSProperties}
    >
      <span aria-hidden="true" className="segmented-thumb rounded-lg bg-inset" />
      <button
        type="button"
        aria-label="Light theme"
        title="Light theme"
        aria-pressed={theme === null ? undefined : theme === "light"}
        onClick={() => chooseTheme("light")}
        className="pressable relative z-10 flex items-center justify-center rounded-lg text-ink dark:text-ink-3 dark:hover:text-ink"
      >
        <Sun />
      </button>
      <button
        type="button"
        aria-label="Dark theme"
        title="Dark theme"
        aria-pressed={theme === null ? undefined : theme === "dark"}
        onClick={() => chooseTheme("dark")}
        className="pressable relative z-10 flex items-center justify-center rounded-lg text-ink-3 hover:text-ink dark:text-ink"
      >
        <Moon />
      </button>
    </div>
  );
}

function Sun() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function Moon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13.6 10.1A5.8 5.8 0 0 1 5.9 2.4a5.8 5.8 0 1 0 7.7 7.7Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
