"""Text of the Word fixtures. Original test writing; all names are invented."""

# style-guide.docx. Each section: (level, title, number, [body paragraphs]); the needle is appended
# to the first body paragraph by the builder. Special blocks are named and built in make_docx.py.
STYLE_GUIDE_TITLE = "Ember & Oak: winter blend promo style guide"
STYLE_GUIDE_PREAMBLE = ("This guide sets the look and sound of the 45-second winter blend promo. "
                        "It is short on purpose.")
STYLE_GUIDE_SECTIONS = [
    (1, "Purpose and audience", "1", [
        "The promo invites people in from the cold. It should feel like the first warm minute indoors."]),
    (2, "Who watches", "1.1", [
        "Neighbours, students and commuters who pass the window every morning."]),
    (2, "Where it plays", "1.2", [
        "The screens by the counter, the shop's social pages and the small cinema two streets away."]),
    (1, "Colour and light", "2", [
        "Warm, low and soft. Practical light only: the window, the lamps and the roaster's glow."]),
    (2, "Palette", "2.1", [
        "Three colours carry the brand. The table lists them with their use.", "@table1"]),
    (3, "Skin tones", "2.1.1", [
        "Skin should look like skin: never orange, never grey."]),
    (3, "Steam and smoke", "2.1.2", [
        "Backlight the steam so it reads against the dark wood of the counter."]),
    (2, "Grading", "2.2", [
        "Lift the shadows slightly and keep the snow white."]),
    (1, "Typography", "3", [
        "One serif for titles and one sans for everything else.", "@bullets"]),
    (2, "Titles", "3.1", [
        "@footnote"]),
    (1, "Sound and music", "4", [
        "@pagebreak-before", "Quiet room tone sits under everything."]),
    (2, "Voice", "4.1", [
        "Mira reads the voice-over in one take, close to the microphone."]),
    (2, "Music bed", "4.2", [
        "@tracked"]),
    (1, "Shot schedule", "5", [
        "Two mornings, before opening. The table shows who is needed when.", "@table2"]),
    (1, "Sign-off", "6", [
        "Send the cut for review with the checklist below.", "@numbered", "@hyperlink"]),
]
BULLETS = [
    (0, "Titles: the brand kit serif, never stretched."),
    (0, "Lower thirds: the sans at 32 px."),
    (1, "Names in bold, roles in regular."),
    (0, "End card: the logo and one line, nothing more."),
]
NUMBERED = [
    "Check the colours against the palette table.",
    "Listen to the mix on small speakers.",
    "Read every title aloud once.",
]
FOOTNOTE_LEAD = "Titles sit in the lower third and never cover a face."
FOOTNOTE_TEXT = "The serif comes from the brand kit; do not stretch or outline it."
TRACKED_BEFORE = "The bed is a slow "
TRACKED_DELETED = "midnight jazz loop NEEDLE-DOCX-DELETED "
TRACKED_INSERTED = "sunrise piano piece NEEDLE-DOCX-INSERTED "
TRACKED_AFTER = "at low volume."
HYPERLINK_BEFORE = "The full brand kit is on "
HYPERLINK_TEXT = "the brand page"
HYPERLINK_AFTER = "."
HYPERLINK_TARGET = "https://example.com/ember-oak/brand-kit"
TABLE1 = [  # gridSpan: row 3's first cell spans two grid columns
    ["Swatch", "Hex", "Use"],
    ["Ember orange", "#C8553D", "Titles and the sign"],
    [("Oak brown #6B4F3A, one merged cell NEEDLE-DOCX-TABLE1", 2), "Backgrounds"],
    ["Cream", "#F3E9DC", "Lower thirds"],
]
TABLE2 = [  # vMerge: "Day 1" spans rows 2-3 and "Day 2" rows 4-5 of the first column
    ["Day", "Time", "Shot"],
    [("Day 1", "restart"), "07:00", "Exterior at dawn"],
    [(None, "continue"), "08:30", "Grinder close-up NEEDLE-DOCX-TABLE2"],
    [("Day 2", "restart"), "07:30", "Latte art"],
    [(None, "continue"), "10:00", "Interview at the bar"],
]

# localized-headings.docx (German Word style ids). (kind, title, number, body)
# kind: h1 = berschrift1, h2 = berschrift2, mychapter = custom style basedOn berschrift1 with its own
# outlineLvl 0, direct = a Standard paragraph with outlineLvl 1 in its own pPr, kapitel2 = custom style
# basedOn berschrift2 without its own outlineLvl (inherits level 2 through basedOn).
DE_TITLE = "Ember & Oak \u2013 Winterspot: Leitfaden"
DE_PREAMBLE = "Dieses Dokument nutzt deutsche Formatvorlagen."
DE_SECTIONS = [
    ("h1", "\u00dcberblick", "1", ["Der Spot dauert 45 Sekunden.", "Er zeigt einen kalten Morgen und ein warmes Caf\u00e9."]),
    ("h2", "Ziel", "1.1", ["Die Leute sollen hereinkommen und sich aufw\u00e4rmen."]),
    ("mychapter", "Farbe und Licht", "2", ["Die Farben sind warm und weich."]),
    ("direct", "Haut\u00f6ne", "2.1", ["Haut soll nat\u00fcrlich aussehen."]),
    ("h1", "Ton und Musik", "3", ["Unter allem liegt leiser Raumklang."]),
    ("kapitel2", "Sprecherin", "3.1", ["Mira spricht den Text in einer Aufnahme."]),
    ("h2", "Musik", "3.2", ["Ein langsames Klavierst\u00fcck."]),
    ("h1", "Abspann", "4", ["Logo und eine Zeile, mehr nicht."]),
]

# no-headings.docx: sentences combined into long plain paragraphs.
PLAIN_SENTENCES = [
    "The first tray of cinnamon buns comes out of the oven at a quarter past six.",
    "Steam from the milk jug drifts past the window and fogs the glass.",
    "A regular taps two coins on the counter, which means a small cortado, extra hot.",
    "The roaster ticks as it cools, and the street outside smells of toast.",
    "Somebody leaves a scarf on the bench by the door, and it waits there all week.",
    "The grinder is cleaned every night, even when everyone is tired.",
    "Oat milk is steamed a little cooler than whole milk so it keeps its sweetness.",
    "The chalk board lists the winter blend at the top in orange letters.",
    "Snow piles up against the step, and the first customer always clears it.",
    "Cups are warmed on top of the machine before the doors open.",
    "A student studies at the corner table with one coffee for three hours.",
    "The sound recordist asks for silence, and the whole room holds its breath.",
    "Spoons are counted at closing time; there are always two missing.",
    "The bakery next door sends over the cakes in a blue crate.",
    "The light from the roaster turns the back wall a soft copper colour.",
    "Somebody hums along to the radio while wiping the tables.",
    "The delivery van parks on the corner every Tuesday at seven.",
    "Mira writes tasting notes in a small notebook kept under the till.",
    "A dog waits outside, tied to the bench, watching the door.",
    "The last pot of filter coffee is poured out at four.",
]
