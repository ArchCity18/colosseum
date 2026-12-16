"use client";

import { useEffect } from "react";

/**
 * Scroll-reveal for the landing page: sections, cards, steps, FAQ rows and
 * the CTA fade/rise in as they enter the viewport. Pure progressive
 * enhancement — content is visible without JS, and reduced-motion users
 * get everything immediately.
 */
export function WelcomeMotion() {
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const targets = document.querySelectorAll(
      ".welcome-section-intro, .welcome-steps li, .welcome-feature, .welcome-privacy-band, .welcome-faq details, .welcome-cta, .welcome-sources"
    );
    targets.forEach((el) => el.classList.add("reveal"));
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.12, rootMargin: "0px 0px -40px 0px" }
    );
    targets.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, []);
  return null;
}
