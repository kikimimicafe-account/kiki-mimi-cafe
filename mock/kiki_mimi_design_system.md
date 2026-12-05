---
name: "Kissaten Midnight Amber"
description: "A quiet, late-night Japanese kissaten design system built on deep roasted espresso surfaces, warm amber accents, and cream serif typography."
---

## Overview

**KIKI-MIMI（聞き耳カフェ メアリー）** is a 24/7 ambient web radio experience where AI characters converse softly at the neighboring table of a quiet, late-night kissaten. The interface is designed to feel like sitting in a dimly lit wooden booth after midnight: never glaring, never loud, and effortless to leave open on a bedside table or desk.

The design style blends **quiet editorial minimalism** with **warm tactile restraint**. Deep charcoal-brown surfaces absorb screen glare, warm cream typography carries the intimacy of overheard dialogue, and muted amber highlights mark only the moments that invite interaction—such as taking a seat or adjusting the room's soundscape.

## Colors

The palette is anchored in deep roasted espresso (`surface: #18120D`) and warm cream (`on-surface: #EEE0D7`) for comfortable late-night reading without halation. Warm amber (`primary: #FFB778` and `primary-container: #C9823E`) evokes a shaded table lamp, reserved for the primary "Take a Seat" action, active toggles, and the subtle live indicator.

```yaml
colors:
  primary: "#FFB778"
  on-primary: "#4C2700"
  primary-container: "#C9823E"
  on-primary-container: "#2E1500"
  secondary: "#E9BE9B"
  on-secondary: "#452A11"
  secondary-container: "#452A11"
  on-secondary-container: "#FFDCC1"
  background: "#18120D"
  on-background: "#EEE0D7"
  surface: "#18120D"
  surface-container-low: "#211A15"
  surface-container: "#251E19"
  surface-container-high: "#302923"
  surface-container-highest: "#3B332D"
  on-surface: "#EEE0D7"
  on-surface-variant: "#D7C3B4"
  outline: "#A08D80"
  outline-variant: "#524439"
  error: "#FFB4AB"
  on-error: "#690005"
```

## Typography

**Shippori Mincho** brings literary, nostalgic kissaten warmth to titles, brand marks, and overheard dialogue. **Noto Sans JP** provides crisp, neutral legibility for sound controls, toggles, and status labels. **JetBrains Mono** renders tabular timestamps (`22:14`) with quiet precision.

```yaml
typography:
  display-lg:
    fontFamily: "Shippori Mincho"
    fontSize: 36px
    fontWeight: 500
    lineHeight: 44px
    letterSpacing: 2.5px
  display-lg-mobile:
    fontFamily: "Shippori Mincho"
    fontSize: 30px
    fontWeight: 500
    lineHeight: 38px
    letterSpacing: 2px
  headline-lg:
    fontFamily: "Shippori Mincho"
    fontSize: 22px
    fontWeight: 500
    lineHeight: 34px
    letterSpacing: 0.5px
  headline-md:
    fontFamily: "Shippori Mincho"
    fontSize: 18px
    fontWeight: 500
    lineHeight: 30px
    letterSpacing: 0.4px
  title-md:
    fontFamily: "Noto Sans JP"
    fontSize: 15px
    fontWeight: 500
    lineHeight: 22px
    letterSpacing: 0.2px
  body-lg:
    fontFamily: "Shippori Mincho"
    fontSize: 17px
    fontWeight: 400
    lineHeight: 30px
    letterSpacing: 0.3px
  body-md:
    fontFamily: "Noto Sans JP"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 22px
    letterSpacing: 0.1px
  body-sm:
    fontFamily: "Noto Sans JP"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0.2px
  label-lg:
    fontFamily: "Noto Sans JP"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 20px
    letterSpacing: 0.5px
  label-md:
    fontFamily: "Noto Sans JP"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.4px
  label-sm:
    fontFamily: "Noto Sans JP"
    fontSize: 11px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0.5px
  mono-sm:
    fontFamily: "JetBrains Mono"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0.5px
```

## Layout & Spacing

Mobile-first single-column layout (`390px` base) that centers as a slim, focused card (`max-w-md`) on desktop viewports, framed by deep espresso negative space. Generous vertical breathing room separates the header, the overheard subtitle stage, and the fixed bottom sound control dock so one-handed thumb operation feels natural.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 16px
  gutter-lg: 24px
  gutter-xl: 32px
  section: 40px
  page-margin: 24px
```

## Elevation & Depth

Hierarchy relies on **tonal surface stepping** (`surface` → `surface-container-low` → `surface-container`) paired with hairline `outline-variant` borders at low opacity, avoiding harsh drop shadows or bright glows.

## Shapes

Soft, understated corners echo worn wooden tables and ceramic cups—never sharp technical rectangles, never bubbly pills except for compact status badges and toggle tracks.

```yaml
rounded:
  sm: 6px
  DEFAULT: 12px
  md: 14px
  lg: 18px
  xl: 24px
  full: 9999px
```

## Motion & Micro-interaction

Transitions are unhurried and gentle, like ambient sound settling into a room. Dialogue lines fade in softly (`450ms`) while previous lines recede upward in opacity. Only the subtle `ON AIR` indicator pulses slowly; nothing else loops.

```yaml
motion:
  state-change:
    duration: 180ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 350ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  dialogue-fade:
    duration: 450ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
```

## Voice & Content Strategy

Copy is polite, understated Japanese with quiet English subtitles. Actions describe the physical metaphor of visiting a cafe: **「席に着く」** (Take a seat) and **「席を立つ」** (Leave the seat). Sound effect cues appear in muted italics (`* カップを置く音 *`) so they never interrupt the cadence of speech.

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Slider** → `@components/slider.html` — `slider-continuous`, `slider-discrete`, `slider-range`
- **Toggle** → `@components/toggle.html` — `toggle-standard`, `toggle-label`, `toggle-description`
