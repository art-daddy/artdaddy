"""Text of the PDF fixtures. Every word is original test writing about an invented cafe.

Ember & Oak, Mira Sol and everyone else named here are fictional.
"""

# interview.pdf: one entry per page. A block is (tag, text); tag "table" carries rows instead.
# "needle" is printed on its own line at the end of the page.
INTERVIEW_PAGES = [
    [
        ("h1", "1 The caf\u00e9"),
        ("h2", "1.1 Morning rush"),
        ("p", "Ember & Oak is a small caf\u00e9 on Larch Street, with eight tables, one long counter and a "
              "roaster that hums behind a glass wall. The doors open at half past six. By seven the queue "
              "reaches the window, and the first tray of cinnamon buns is gone."),
        ("p", "This booklet is the transcript of a long conversation with Mira Sol, who runs the bar on "
              "weekday mornings. We talked after the lunch rush, over two flat whites, while the crew packed "
              "away the lights from the winter blend shoot."),
        ("p", "Q: What does a morning look like from behind the bar?"),
        ("p", "Mira: Loud. The grinder never really stops. I call out names, I steam milk, I wipe the "
              "counter, and somewhere in between I drink half a cup of something that went cold an hour ago."),
    ],
    [
        ("h2", "1.2 Regulars and rituals"),
        ("p", "Q: Who comes in first?"),
        ("p", "Mira: The same four people, nearly every day. A nurse coming off a night shift, two builders "
              "from the site on the corner, and a retired teacher who orders a small cortado, extra hot, and "
              "reads the paper for exactly twenty minutes."),
        ("p", "Q: Do they know each other?"),
        ("p", "Mira: They do now. The builders save the window seat for the nurse. Nobody planned it. A "
              "caf\u00e9 does that if you leave it alone for long enough."),
        ("p", "Q: What is the ritual you would miss most?"),
        ("p", "Mira: The first shot of the day. I pull it, I taste it, and I decide whether the grind is "
              "right. Everyone waits for that nod."),
    ],
    [
        ("h1", "2 The winter blend"),
        ("p", "The winter blend arrives in November and leaves when the snow does. It is a mix of two "
              "coffees: one grown high on a cool hillside, one from a warm valley farm."),
        ("h2", "2.1 Tasting notes"),
        ("p", "Mira: The high coffee is bright, like orange peel. The valley coffee is heavy: dark chocolate, "
              "toast, a little smoke. On their own they are fine. Together they taste like coming in from "
              "the cold."),
        ("h3", "2.1.1 Cr\u00e8me br\u00fbl\u00e9e finish"),
        ("p", "Q: The bag says the finish is like cr\u00e8me br\u00fbl\u00e9e. Is that true?"),
        ("p", "Mira: Almost. When the milk is steamed just right you get burnt sugar at the end of each sip. "
              "Not sweet exactly. More like the crust you crack with a spoon."),
    ],
    [
        ("p", "Q: How did you settle on the ratio?"),
        ("p", "Mira: Twelve tastings over two weeks. We tried it as espresso, as a flat white, as filter. "
              "The valley coffee kept winning the milk drinks and the hillside one kept winning the black "
              "ones, so we stopped at sixty to forty."),
        ("p", "Q: Sixty of which?"),
        ("p", "Mira: Sixty valley, forty hillside. People drink milk in winter. We served the blend to the "
              "regulars for a week without telling them and watched the cups come back empty."),
        ("p", "Q: And the roast?"),
        ("p", "Mira: Medium, a bit darker than our summer coffee. Dark enough for milk, light enough that "
              "the orange note survives."),
    ],
    [
        ("h2", "2.2 Shot list"),
        ("p", "The promo runs for forty-five seconds. This is the shot list the crew worked from on both "
              "mornings."),
        ("table", [
            ["Shot", "Seconds", "What we see", "Sound"],
            ["1", "0-4", "Steam rising from a cup by the window", "Room tone, a spoon on china"],
            ["2", "4-9", "The grinder, very close, beans falling", "Grinder, then one piano note"],
            ["3", "9-16", "Mira pouring a rosetta", "Mira: winter is for slow coffee"],
            ["4", "16-24", "Snow outside NEEDLE-PDF-TABLE", "Door bell, boots on the mat"],
            ["5", "24-36", "The winter blend bag, then a cup on the counter", "Voice-over, line two"],
            ["6", "36-45", "The sign over the counter at dusk", "Music swells and ends"],
        ]),
        ("p", "All timings are in seconds from the first frame. The voice-over is recorded separately."),
    ],
    [
        ("h1", "3 Mira Sol at the bar"),
        ("h2", "3.1 First job"),
        ("p", "Q: How did you start here?"),
        ("p", "Mira: I came in to ask about a dishwashing job and stayed for six winters. The owner at the "
              "time made me taste every coffee on the board before I was allowed to carry a tray."),
        ("p", "Q: What did you learn from washing dishes?"),
        ("p", "Mira: Speed, and that cups come back with stories. Lipstick on the rim means a long talk. A "
              "spoon left upright means somebody left in a hurry."),
    ],
    [
        ("h2", "3.2 The jalape\u00f1o mocha"),
        ("p", "Q: The menu has a jalape\u00f1o mocha. Whose idea was that?"),
        ("p", "Mira: Nobody's. Someone mixed up two spice jars on a busy Saturday. The customer finished the "
              "cup, came back, and asked for another one exactly like it."),
        ("p", "Q: So it stayed?"),
        ("p", "Mira: Only in winter. It is chocolate, a shot of the blend and a pinch of green chilli. In "
              "summer it is far too much."),
    ],
    [
        ("h3", "3.2.1 What went wrong"),
        ("p", "Q: Did it always work?"),
        ("p", "Mira: No. The first week we used too much chilli and a student cried into his scarf. We "
              "weighed the pinch after that: half a gram, no more."),
        ("p", "Q: Is the mocha in the promo?"),
        ("p", "Mira: No. The crew wanted one calm drink on screen, and the mocha is not calm."),
    ],
    [
        ("h1", "4 Filming day"),
        ("p", "We filmed on two mornings before opening. The crew arrived at five with two cameras, a "
              "slider, a small light and a very patient sound recordist."),
        ("p", "Q: What surprised you about being filmed?"),
        ("p", "Mira: How long everything takes. Pouring a rosetta takes four seconds. Filming one took most "
              "of an hour. My hands shook on the first eight tries."),
        ("p", "Q: Which take is in the edit?"),
        ("p", "Mira: Take nine. We do not talk about the first eight."),
    ],
    [
        ("p", "The steam wand was the loudest problem. It drowned every line of dialogue, so we recorded "
              "steam on its own and laid it under the shots later."),
        ("p", "Snow arrived on the second morning, which nobody had planned. The crew ran outside for the "
              "shot of boots being stamped on the mat, and that shot now opens the second half of the promo."),
        ("p", "By half past six the regulars were at the door. The teacher asked to be in the background of "
              "the wide shot. He wore his best scarf."),
    ],
    [
        ("h1", "5 What we learned"),
        ("p", "Forty-five seconds is short. Every shot has to earn its place, and the ones we loved most were "
              "not always the ones that stayed."),
        ("h2", "5.1 For the next promo"),
        ("p", "Film the roaster in daylight; the evening shot was too dark to grade."),
        ("p", "Record room tone at the start of each morning, before the machine warms up."),
        ("p", "Keep the regulars in frame. They are the real story, and they know it."),
    ],
    [
        ("h1", "6 Credits"),
        ("p", "Interview and edit: the Ember & Oak in-house crew."),
        ("p", "Barista: Mira Sol."),
        ("p", "Music: a slow piano piece recorded for this promo."),
        ("p", "Ember & Oak, Mira Sol and everyone else in this booklet are invented. This document is a test "
              "fixture."),
    ],
]

# Accented phrases that each appear on exactly one page (checked by the verifier).
INTERVIEW_ACCENT_NEEDLES = [
    ("caf\u00e9 on Larch Street", 1),
    ("cr\u00e8me br\u00fbl\u00e9e. Is that true?", 3),
    ("jalape\u00f1o mocha. Whose idea", 7),
]

BRIEF_PAGES = [
    [
        ("h1", "Winter blend promo: production brief"),
        ("p", "Client: Ember & Oak, a small caf\u00e9 (invented for this test)."),
        ("p", "Length: 45 seconds. Delivery: 1920 x 1080 at 30 frames per second, plus a 1080 x 1920 cut "
              "for phones."),
        ("p", "Story: a cold street, a warm room, a cup of the winter blend. No voice in the first ten "
              "seconds."),
    ],
    [
        ("h2", "Tone and look"),
        ("p", "Warm, quiet and a little sleepy, like the first hour after opening. Practical light only: the "
              "window, the lamps over the counter and the glow of the roaster."),
        ("p", "Avoid fast cuts. Hold each shot long enough to smell it."),
    ],
    [
        ("h2", "Schedule"),
        ("p", "Morning one: exteriors at sunrise, the grinder, the pour."),
        ("p", "Morning two: the regulars, the interview, the end card."),
        ("p", "First cut due one week after the shoot; final mix two days later."),
    ],
]

ENCRYPTED_PAGES = [
    [("h1", "Locked notes"), ("p", "The winter blend price list is not public yet.")],
    [("h2", "Supplier notes"), ("p", "Two farms, one roast day a week, twelve bags per batch.")],
]

# non-latin.pdf. Sentences written for this fixture (simple, harmless).
HI_TITLE = "1 \u0938\u0941\u092c\u0939 \u0915\u0940 \u0915\u0949\u092b\u093c\u0940"  # "Morning coffee"
HI_1 = ("\u0938\u0930\u094d\u0926\u093f\u092f\u094b\u0902 \u0915\u0940 \u0928\u0908 "
        "\u0915\u0949\u092b\u093c\u0940 \u0906\u091c \u0938\u0947 \u092e\u093f\u0932\u0947\u0917\u0940\u0964")
HI_2 = ("\u0907\u0938 \u0915\u0949\u092b\u093c\u0940 \u092e\u0947\u0902 \u0926\u093e\u0932\u091a\u0940\u0928\u0940 "
        "\u0915\u0940 \u0939\u0932\u094d\u0915\u0940 \u0916\u0941\u0936\u092c\u0942 \u0939\u0948\u0964")
JA_TITLE = "1.1 \u51ac\u306e\u30d6\u30ec\u30f3\u30c9"  # "Winter blend"
JA_1 = "\u51ac\u306e\u30d6\u30ec\u30f3\u30c9\u306f\u4eca\u65e5\u304b\u3089\u8ca9\u58f2\u3057\u307e\u3059\u3002"
AR_TITLE = "2 \u0642\u0647\u0648\u0629 \u0627\u0644\u0634\u062a\u0627\u0621"  # "Winter coffee"
AR_1 = ("\u0627\u0644\u0642\u0647\u0648\u0629 \u0627\u0644\u0634\u062a\u0648\u064a\u0629 "
        "\u0645\u062a\u0648\u0641\u0631\u0629 \u0627\u0644\u064a\u0648\u0645.")
AR_2 = "\u0631\u0627\u0626\u062d\u0629 \u0627\u0644\u0642\u0631\u0641\u0629 \u062e\u0641\u064a\u0641\u0629."
JA_2 = "\u30b7\u30ca\u30e2\u30f3\u306e\u9999\u308a\u304c\u3057\u307e\u3059\u3002"

NONLATIN_PAGES = [
    [("h1", HI_TITLE, "hi"), ("p", HI_1, "hi"), ("p", HI_2, "hi"), ("h2", JA_TITLE, "ja"), ("p", JA_1, "ja")],
    [("h1", AR_TITLE, "ar"), ("p", AR_1, "ar"), ("p", AR_2, "ar"), ("p", JA_2, "ja")],
]
NONLATIN_STRINGS = [  # (language, text, page)
    ("hi", HI_1, 1), ("hi", HI_2, 1), ("ja", JA_1, 1),
    ("ar", AR_1, 2), ("ar", AR_2, 2), ("ja", JA_2, 2),
]

SCANNED_PAGES = [
    ["Ember & Oak - delivery note (scanned)", "Winter blend: 12 bags of 1 kg", "Received by the morning shift",
     "Checked: 12 of 12", "NEEDLE-SCAN-P1"],
    ["Page 2 of 2", "Milk order: 40 litres oat, 60 litres whole", "Cups: 500 small, 300 large",
     "NEEDLE-SCAN-P2"],
]

P25_PARTS = {1: "Part A: Beans", 6: "Part B: Milk", 11: "Part C: Cups", 16: "Part D: Light", 21: "Part E: Sound"}
CARD_LINES = [
    "Notes on the winter blend, one card per page.",
    "Grind a little finer on cold mornings.",
    "Warm the cups before the first pour.",
    "Oat milk foams best just below sixty degrees.",
    "Wipe the steam wand after every drink.",
    "Taste the first shot before opening.",
    "Keep the roaster door closed while it cools.",
]
