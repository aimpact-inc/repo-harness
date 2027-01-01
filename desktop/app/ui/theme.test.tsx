import { describe, expect, open, test } from "nsh/test";
import { DARK_TOKENS, LIGHT_TOKENS, type TokenMap } from "./resolved-tokens.fixture";


interface TokenSnapshot {
  colorScheme: string;
  tokens: TokenMap;
}

function readSnapshot(texts: string[]): TokenSnapshot {
  const raw = texts.find((entry) => entry.startsWith('{"colorScheme":'));
  if (!raw) throw new Error(`Missing the token snapshot in rendered texts: ${JSON.stringify(texts)}`);
  return JSON.parse(raw) as TokenSnapshot;
}

// --- WCAG 2.x contrast over resolved tokens -------------------------------------------------------

type Rgba = readonly [number, number, number, number];

function parseColor(value: string | number | undefined, name: string): Rgba {
  if (typeof value !== "string" || !/^#[0-9a-f]{8}$/.test(value)) {
    throw new Error(`Token ${name} is not a resolved #rrggbbaa color: ${String(value)}`);
  }
  const channel = (at: number) => parseInt(value.slice(at, at + 2), 16);
  return [channel(1), channel(3), channel(5), channel(7) / 255];
}

/** Source-over compositing of a (possibly translucent) color onto an opaque one. */
function over(top: Rgba, base: Rgba): Rgba {
  const a = top[3];
  return [top[0] * a + base[0] * (1 - a), top[1] * a + base[1] * (1 - a), top[2] * a + base[2] * (1 - a), 1];
}

function luminance(color: Rgba): number {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2]);
}

/** A token name, optionally at an opacity such as `success/15`. */
function resolve(tokens: TokenMap, name: string): Rgba {
  const [token, percent] = name.split("/");
  const color = parseColor(tokens[token!], token!);
  return percent === undefined ? color : [color[0], color[1], color[2], color[3] * (Number(percent) / 100)];
}

/** Text over a fill that sits on an opaque surface: the fill is composited onto the surface, then the text onto it. */
function contrast(tokens: TokenMap, text: string, fill: string, surface = fill): number {
  return layeredContrast(tokens, text, [surface, fill]);
}

/** Text over stacked fills, bottom first: the first is opaque, each next one is composited onto those under it. */
function layeredContrast(tokens: TokenMap, text: string, layers: readonly string[]): number {
  const back = layers.slice(1).reduce((under, layer) => over(resolve(tokens, layer), under), resolve(tokens, layers[0]!));
  const front = over(resolve(tokens, text), back);
  const [hi, lo] = [luminance(front), luminance(back)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** [text, fill, opaque surface under the fill] */
type Pair = readonly [string, string, string?];

/** Body text, WCAG AA 4.5:1: each surface's foreground, secondary text, and the filled controls' labels. */
const BODY_PAIRS: readonly Pair[] = [
  ["foreground", "background"],
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
  ["sidebar-foreground", "sidebar"],
  ["primary-foreground", "primary"],
  ["secondary-foreground", "secondary"],
  ["accent-foreground", "accent"],
  ["sidebar-accent-foreground", "sidebar-accent"],
  ["sidebar-primary-foreground", "sidebar-primary"],
  ["muted-foreground", "background"],
  ["muted-foreground", "card"],
  ["muted-foreground", "popover"],
  ["muted-foreground", "sidebar"],
  ["brand-text", "rh-accent-tint", "sidebar"],
  ["memo-foreground", "memo"],
  ["link", "background"],
  ["link", "card"],
  // An `outline` badge's label on a selected `Item` (History's milestone chips).
  ["foreground", "accent"],
];

/**
 * Status text, 4.5:1. Paper & Ink keeps a fill step (`success`, `warning`, `destructive`, `info`) and a text step
 * (`success-text`, `warning-text`, `danger-text`, `info-text`) per status; the kit writes status words and `StatusIcon`
 * marks in the text step: on the page, on a card and on the badges' own `/15` tint. `StatusIcon` `accent` draws in
 * `brand-text`. Filled destructive controls use the host's foreground on the actual fill opacity.
 */
function statusPairs(scheme: "light" | "dark"): readonly Pair[] {
  return [
    ["success-text", "background"],
    ["success-text", "card"],
    ["warning-text", "background"],
    ["warning-text", "card"],
    ["danger-text", "background"],
    ["danger-text", "card"],
    ["success-text", "success/15", "card"],
    ["warning-text", "warning/15", "card"],
    ["danger-text", "destructive/15", "card"],
    ["info-text", "background"],
    ["info-text", "card"],
    ["info-text", "info/15", "card"],
    ["brand-text", "background"],
    ["brand-text", "card"],
    ["destructive-foreground", scheme === "light" ? "destructive" : "destructive/60", "card"],
  ];
}

/**
 * Non-text marks, 3:1: the status fills used as dots and icons, on the page and on a card; `Item` `warning`'s outline
 * (`warning-text`) on the page and on a card.
 */
const MARK_PAIRS: readonly Pair[] = [
  ["success", "background"],
  ["success", "card"],
  ["destructive", "background"],
  ["destructive", "card"],
  ["ring", "background"],
  ["warning-text", "background"],
  ["warning-text", "card"],
];

/**
 * A pressable `Item`'s washes (`item.tsx`): hovered and pressed, on a card and on the page. A `warning` badge and a link
 * on the row keep 4.5:1 under each (Rules' candidate rows carry both).
 */
function itemWashFailures(tokens: TokenMap, scheme: "light" | "dark"): string[] {
  const washes = scheme === "light" ? ["accent/30", "accent/50"] : ["accent/50", "accent"];
  return ["card", "background"].flatMap((surface) =>
    washes.flatMap((wash) =>
      [
        { pair: `warning badge on ${wash} over ${surface}`, ratio: layeredContrast(tokens, "warning-text", [surface, wash, "warning/15"]) },
        { pair: `link on ${wash} over ${surface}`, ratio: layeredContrast(tokens, "link", [surface, wash]) },
      ]
        .filter((entry) => entry.ratio < 4.5)
        .map((entry) => `${entry.pair}: ${entry.ratio.toFixed(2)}:1 < 4.5:1`),
    ),
  );
}

/** `Progress`'s `primary` run on its rail over a card: `primary/20` in light, `muted` in dark (`progress.tsx`). */
function progressRunPair(scheme: "light" | "dark"): Pair {
  return ["primary", scheme === "light" ? "primary/20" : "muted", "card"];
}

/**
 * `Button` `overlay`'s hover ring over a picture: a `foreground` border inside a `card` halo. Against a pixel of any
 * color, the better of the two tones' contrasts reaches its minimum where they are equal, at the square root of the tones' own
 * contrast; that floor holds 3:1 on any picture.
 */
function twoToneRingFloor(tokens: TokenMap): number {
  return Math.sqrt(contrast(tokens, "foreground", "card"));
}

/**
 * Paper & Ink's own trade-off: the `warning` fill (`#D9870A`, the design system's amber) is 2.65:1 on the light page and
 * 2.83:1 on a card, under the 3:1 a mark needs. The kit uses `warning` as a `/15` tint and as a `ProgressSegments` run
 * beside its words. Held at a 2.6:1 floor so an override cannot push it further down; the value is the design system's.
 */
const PAPER_INK_TRADE_OFF_PAIRS: readonly Pair[] = [
  ["warning", "background"],
  ["warning", "card"],
];

/**
 * shadcn/ui's own trade-off, kept verbatim: an inactive tab's label (`muted-foreground`) on the `muted` tab list is
 * 4.39:1 in light zinc. Held at a 4.3:1 floor so an override cannot push it further down.
 */
const SHADCN_TRADE_OFF_PAIRS: readonly Pair[] = [["muted-foreground", "muted"]];

function contrastFailures(tokens: TokenMap, pairs: readonly Pair[], minimum: number): string[] {
  return pairs
    .map(([text, fill, surface]) => ({
      pair: `${text} on ${fill}${surface ? ` over ${surface}` : ""}`,
      ratio: contrast(tokens, text, fill, surface),
    }))
    .filter((entry) => entry.ratio < minimum)
    .map((entry) => `${entry.pair}: ${entry.ratio.toFixed(2)}:1 < ${minimum}:1`);
}

/** Rendered text over rendered fills, bottom first; a missing fill (a view with no background) adds nothing. */
function layeredColors(
  text: string | number | null | undefined,
  layers: readonly (string | number | null | undefined)[],
  label: string,
): number {
  const [base, ...fills] = layers;
  const back = fills.reduce<Rgba>(
    (under, fill, at) => (fill == null ? under : over(parseColor(fill, `${label} layer ${at + 1}`), under)),
    parseColor(base ?? undefined, `${label} surface`),
  );
  const front = over(parseColor(text ?? undefined, `${label} text`), back);
  const [hi, lo] = [luminance(front), luminance(back)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function contrastColors(
  text: string | number | null | undefined,
  fill: string | number | null | undefined,
  surface: string | number | null | undefined,
  label: string,
): number {
  const base = parseColor(surface ?? undefined, `${label} surface`);
  const back = fill == null ? base : over(parseColor(fill, `${label} fill`), base);
  const front = over(parseColor(text ?? undefined, `${label} text`), back);
  const [hi, lo] = [luminance(front), luminance(back)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const OPEN = { platform: "macos", width: 1000, height: 1200 } as const;

describe("the kit's Paper & Ink theme (app/ui/README.md § Tokens)", () => {
  test("resolves the complete light and dark token sets and follows the OS appearance", async () => {
    const app = await open("./theme.fixture.tsx", { ...OPEN, colorScheme: "dark" });
    expect(readSnapshot(app.texts())).toEqual({ colorScheme: "dark", tokens: DARK_TOKENS });
    expect(app.viewStyle("id:theme-root")?.backgroundColor).toBe(DARK_TOKENS.background);

    await app.setColorScheme("light");
    expect(readSnapshot(app.texts())).toEqual({ colorScheme: "light", tokens: LIGHT_TOKENS });
    expect(app.viewStyle("id:theme-root")?.backgroundColor).toBe(LIGHT_TOKENS.background);
  });

  test("gates text and mark contrast of the resolved tokens in both appearances", async () => {
    const app = await open("./theme.fixture.tsx", { ...OPEN, colorScheme: "light" });
    for (const scheme of ["light", "dark"] as const) {
      await app.setColorScheme(scheme);
      const { tokens, colorScheme } = readSnapshot(app.texts());
      expect(colorScheme).toBe(scheme);
      expect({ scheme, failures: contrastFailures(tokens, BODY_PAIRS, 4.5) }).toEqual({ scheme, failures: [] });
      expect({ scheme, failures: contrastFailures(tokens, statusPairs(scheme), 4.5) }).toEqual({ scheme, failures: [] });
      expect({ scheme, failures: contrastFailures(tokens, [...MARK_PAIRS, progressRunPair(scheme)], 3) }).toEqual({ scheme, failures: [] });
      expect({ scheme, overlayRing: twoToneRingFloor(tokens) >= 3 }).toEqual({ scheme, overlayRing: true });
      expect({ scheme, failures: contrastFailures(tokens, SHADCN_TRADE_OFF_PAIRS, 4.3) }).toEqual({ scheme, failures: [] });
      expect({ scheme, failures: contrastFailures(tokens, PAPER_INK_TRADE_OFF_PAIRS, 2.6) }).toEqual({ scheme, failures: [] });
      expect({ scheme, failures: itemWashFailures(tokens, scheme) }).toEqual({ scheme, failures: [] });

      const pageBg = app.viewStyle("id:theme-root")?.backgroundColor;
      const renderedPairs: readonly { pair: string; ratio: number }[] = [
        ...["btn-destructive", "badge-destructive"].map(id => {
          const text = app.spanStyle(`id:${id} >> text:Destructive`).color;
          expect(text).toBe(tokens["destructive-foreground"]);
          return { pair: id, ratio: contrastColors(text, app.viewStyle(`id:${id}`)?.backgroundColor, pageBg, id) };
        }),
        {
          pair: "SidebarGroupLabel on Sidebar",
          ratio: contrastColors(
            app.spanStyle("id:sidebar >> text:Section").color,
            app.viewStyle("id:sidebar")?.backgroundColor,
            pageBg,
            "sidebar heading",
          ),
        },
        {
          pair: "Button(link) on background",
          ratio: contrastColors(
            app.spanStyle("id:btn-link >> text:Link").color,
            app.viewStyle("id:btn-link")?.backgroundColor,
            pageBg,
            "link button",
          ),
        },
        {
          pair: "Badge(outline) on a selected Item",
          ratio: contrastColors(
            app.spanStyle("id:badge-on-selected >> text:+2").color,
            app.viewStyle("id:badge-on-selected")?.backgroundColor,
            app.viewStyle("id:item-selected")?.backgroundColor,
            "outline badge on a selected item",
          ),
        },
        {
          pair: "Button(default, selected)",
          ratio: contrastColors(
            app.spanStyle("id:btn-default-selected >> text:Selected Default").color,
            app.viewStyle("id:btn-default-selected")?.backgroundColor,
            pageBg,
            "selected default button",
          ),
        },
        {
          pair: "Button(destructive, selected)",
          ratio: contrastColors(
            app.spanStyle("id:btn-destructive-selected >> text:Selected Destructive").color,
            app.viewStyle("id:btn-destructive-selected")?.backgroundColor,
            pageBg,
            "selected destructive button",
          ),
        },
        {
          pair: "Badge(warning, overPicture)",
          ratio: contrastColors(
            app.spanStyle("id:badge-warning-picture >> text:Warning on a picture").color,
            app.viewStyle("id:badge-warning-picture")?.backgroundColor,
            app.viewStyle("id:badge-warning-picture-underlay")?.backgroundColor,
            "warning badge over a picture",
          ),
        },
        {
          pair: "Badge(outline, overPicture)",
          ratio: contrastColors(
            app.spanStyle("id:badge-outline-picture >> text:Outline on a picture").color,
            app.viewStyle("id:badge-outline-picture")?.backgroundColor,
            app.viewStyle("id:badge-outline-picture-underlay")?.backgroundColor,
            "outline badge over a picture",
          ),
        },
        {
          pair: "Item(static) title on Card",
          ratio: contrastColors(
            app.spanStyle("id:item-static >> text:Static row").color,
            app.viewStyle("id:item-static")?.backgroundColor,
            app.viewStyle("id:item-card")?.backgroundColor,
            "static item title",
          ),
        },
        {
          pair: "Button(outline, selected)",
          ratio: contrastColors(
            app.spanStyle("id:btn-outline-selected >> text:Selected Outline").color,
            app.viewStyle("id:btn-outline-selected")?.backgroundColor,
            pageBg,
            "selected outline button",
          ),
        },
        {
          pair: "Button(link, selected)",
          ratio: contrastColors(
            app.spanStyle("id:btn-link-selected >> text:Selected Link").color,
            app.viewStyle("id:btn-link-selected")?.backgroundColor,
            pageBg,
            "selected link button",
          ),
        },
      ];
      // The badges' underlay is opaque, so no pixel of the picture under it shows through.
      expect(app.viewStyle("id:badge-warning-picture-underlay")?.backgroundColor?.endsWith("ff")).toBe(true);
      expect(app.viewStyle("id:badge-outline-picture-underlay")?.backgroundColor?.endsWith("ff")).toBe(true);
      // A row without an action is static and shows at full opacity.
      expect(app.viewStyle("id:item-static")?.effectiveOpacity).toBe(1);
      expect(app.accessibility("id:item-static")?.role ?? null).not.toBe("button");
      const renderedFailures = renderedPairs
        .filter((entry) => entry.ratio < 4.5)
        .map((entry) => `${entry.pair}: ${entry.ratio.toFixed(2)}:1 < 4.5:1`);
      expect({ scheme, renderedFailures }).toEqual({ scheme, renderedFailures: [] });
    }
  });

  test("draws shadcn/ui's variants from the tokens", async () => {
    const app = await open("./theme.fixture.tsx", { ...OPEN, colorScheme: "light" });
    const fill = (id: string) => app.viewStyle(`id:${id}`)?.backgroundColor ?? null;
    const text = (id: string, label: string) => app.spanStyle(`id:${id} >> text:${label}`).color;

    expect(fill("btn-default")).toBe(LIGHT_TOKENS.primary);
    expect(text("btn-default", "Default")).toBe(LIGHT_TOKENS["primary-foreground"]);
    expect(fill("btn-secondary")).toBe(LIGHT_TOKENS.secondary);
    expect(text("btn-secondary", "Secondary")).toBe(LIGHT_TOKENS["secondary-foreground"]);
    expect(fill("btn-outline")).toBe(LIGHT_TOKENS.background);
    expect(fill("btn-ghost")).toBeNull();
    expect(fill("btn-destructive")).toBe(LIGHT_TOKENS.destructive);
    expect(text("btn-destructive", "Destructive")).toBe(LIGHT_TOKENS["destructive-foreground"]);
    expect(fill("btn-default-selected")).toBe(LIGHT_TOKENS.accent);
    expect(text("btn-default-selected", "Selected Default")).toBe(LIGHT_TOKENS["accent-foreground"]);
    expect(fill("btn-destructive-selected")).toBe(LIGHT_TOKENS.accent);
    expect(text("btn-destructive-selected", "Selected Destructive")).toBe(LIGHT_TOKENS["accent-foreground"]);
    expect(fill("btn-outline-selected")).toBe(LIGHT_TOKENS.accent);
    expect(fill("btn-link-selected")).toBe(LIGHT_TOKENS.accent);
    expect(fill("btn-link")).toBeNull();
    // `overlay` marks its selection with a ring only: the picture under the hit area stays visible.
    expect(fill("btn-overlay-selected")).toBeNull();
    expect(text("btn-link", "Link")).toBe(LIGHT_TOKENS.link);
    expect(app.accessibility("id:btn-link")?.role).toBe("button");
    expect(app.accessibility("id:btn-link-role")?.role).toBe("link");
    // The Select chevron draws at full `muted-foreground` (shadcn/ui's `opacity-50` leaves it near 2.2:1).
    expect(app.viewStyle("id:select-chevron")?.effectiveOpacity).toBe(1);
    expect(fill("sidebar")).toBe(LIGHT_TOKENS.sidebar);
    expect(text("sidebar", "Section")).toBe(LIGHT_TOKENS["muted-foreground"]);
    expect(app.layout("id:btn-default")?.height).toBe(36);
    expect(app.layout("id:btn-sm")?.height).toBe(32);
    expect(app.layout("id:btn-lg")?.height).toBe(40);

    expect(fill("badge-default")).toBe(LIGHT_TOKENS.primary);
    expect(fill("badge-secondary")).toBe(LIGHT_TOKENS.secondary);
    expect(fill("badge-outline")).toBeNull();
    expect(fill("badge-destructive")).toBe(LIGHT_TOKENS.destructive);
    expect(text("badge-success", "Success")).toBe(LIGHT_TOKENS["success-text"]);
    expect(text("badge-warning", "Warning")).toBe(LIGHT_TOKENS["warning-text"]);
    expect(text("badge-info", "Info")).toBe(LIGHT_TOKENS["info-text"]);
    expect(text("badge-danger", "Danger")).toBe(LIGHT_TOKENS["danger-text"]);

    // ProgressSegments: each run in its status fill, as wide as its share; an empty run draws nothing.
    expect(fill("segments")).toBe(LIGHT_TOKENS.muted);
    expect(fill("segments-success")).toBe(LIGHT_TOKENS.success);
    expect(fill("segments-danger")).toBe(LIGHT_TOKENS.destructive);
    expect(app.shows("id:segments-warning")).toBe(false);
    expect(app.layout("id:segments-success")?.width).toBe(120);
    expect(app.layout("id:segments-danger")?.width).toBe(40);

    expect(fill("card")).toBe(LIGHT_TOKENS.card);
    expect(text("alert-destructive", "Alert Title")).toBe(LIGHT_TOKENS["danger-text"]);

    expect(app.accessibility("id:tab-a")?.selected).toBe(true);
    await app.press("id:tab-b");
    expect(app.accessibility("id:tab-b")?.selected).toBe(true);
    expect(app.accessibility("id:tab-a")?.selected).toBe(false);

    // Text children that read a signal follow it (the kit renders children in a binding, not once).
    expect(app.accessibility("id:switch")?.checked).toBe("false");
    expect(app.texts()).toContain("Badge off");
    expect(app.texts()).toContain("Button off");
    await app.press("id:switch");
    expect(app.accessibility("id:switch")?.checked).toBe("true");
    expect(app.texts()).toContain("Badge on");
    expect(app.texts()).toContain("Button on");

    await app.setColorScheme("dark");
    expect(fill("btn-default")).toBe(DARK_TOKENS.primary);
    expect(fill("btn-default-selected")).toBe(DARK_TOKENS.input);
    expect(text("btn-default-selected", "Selected Default")).toBe(DARK_TOKENS["accent-foreground"]);
    expect(fill("btn-destructive-selected")).toBe(DARK_TOKENS.input);
    expect(text("btn-destructive-selected", "Selected Destructive")).toBe(DARK_TOKENS["accent-foreground"]);
    expect(fill("btn-outline-selected")).toBe(DARK_TOKENS.input);
    expect(fill("btn-link-selected")).toBe(DARK_TOKENS.accent);
    expect(text("btn-link-selected", "Selected Link")).toBe(DARK_TOKENS.link);
    expect(text("btn-link", "Link")).toBe(DARK_TOKENS.link);
    expect(fill("card")).toBe(DARK_TOKENS.card);
  });

  test("keeps a selected default and destructive button on the accent fill under the pointer", async () => {
    const app = await open("./theme.fixture.tsx", { ...OPEN, colorScheme: "light" });
    for (const scheme of ["light", "dark"] as const) {
      await app.setColorScheme(scheme);
      const tokens = scheme === "light" ? LIGHT_TOKENS : DARK_TOKENS;
      for (const [id, label] of [
        ["btn-default-selected", "Selected Default"],
        ["btn-destructive-selected", "Selected Destructive"],
      ] as const) {
        await app.hover(`id:${id}`);
        const fill = app.viewStyle(`id:${id}`)?.backgroundColor;
        const textColor = app.spanStyle(`id:${id} >> text:${label}`).color;
        const ratio = contrastColors(textColor, fill, app.viewStyle("id:theme-root")?.backgroundColor, `hovered ${id}`);
        expect({ scheme, id, fill, ratio: ratio >= 4.5 }).toEqual({ scheme, id, fill: tokens.accent, ratio: true });
      }
    }
  });

  test("keeps a warning badge and a link on a hovered row at 4.5:1", async () => {
    const app = await open("./theme.fixture.tsx", { ...OPEN, colorScheme: "light" });
    const bg = (id: string) => app.viewStyle(`id:${id}`)?.backgroundColor;
    for (const scheme of ["light", "dark"] as const) {
      await app.setColorScheme(scheme);
      await app.hover("id:item-wash");
      const washed = bg("item-wash") != null;
      const badge = layeredColors(
        app.spanStyle("id:badge-on-wash >> text:Unpromoted").color,
        [bg("wash-card"), bg("item-wash"), bg("badge-on-wash")],
        "warning badge on a hovered row",
      );
      await app.hover("id:btn-link-on-wash");
      const link = layeredColors(
        app.spanStyle("id:btn-link-on-wash >> text:Merged PR").color,
        [bg("wash-card"), bg("item-wash"), bg("btn-link-on-wash")],
        "hovered link on a row",
      );
      expect({ scheme, washed, badge: badge >= 4.5, link: link >= 4.5 }).toEqual({
        scheme,
        washed: true,
        badge: true,
        link: true,
      });
      // The hovered link keeps its label at full opacity.
      expect(app.viewStyle("id:btn-link-on-wash")?.effectiveOpacity).toBe(1);
    }
  });

  test("keeps CJK typed into Input intact on Windows (byok-sdk ADR-052 D4)", async () => {
    const windows = await open("./theme.fixture.tsx", { ...OPEN, platform: "windows", colorScheme: "light" });
    await windows.type("id:cjk-input", "你好世界");
    expect(windows.value("id:cjk-input")).toBe("你好世界");
  });
});
