export type Theme = "light" | "dark";

export const THEME_KEY = "aether-theme";

/**
 * Runs in <head> while the page is parsed, before anything is painted: a saved choice wins,
 * otherwise the system setting. Without it a dark-theme visitor would see the light page flash
 * first, since the server cannot know which theme to send.
 */
export const THEME_SCRIPT = `(function(){var t;try{t=localStorage.getItem(${JSON.stringify(THEME_KEY)})}catch(e){}if(t!=="light"&&t!=="dark")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.dataset.theme=t})()`;
