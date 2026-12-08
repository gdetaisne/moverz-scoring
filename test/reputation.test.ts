import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { completeJsonWithFallback, type LlmClient } from "../src/llm/client.js";
import {
  buildHeuristicVigilance,
  categoriesFromLlmAnswer,
  categoryScore,
  deriveReputationSnapshot,
  deriveVigilanceSnapshot,
  detectFakeReviews,
  isNeutralisedOccurrence,
  mergeContinuedReviews,
  quoteFoundInReview,
  reputationVolumeCap,
  VIGILANCE_NO_REVIEWS_SCORE,
  weightedProblemCount,
} from "../src/reputation.js";
import { review, reviewsOf } from "./helpers.js";

function fakeLlm(answer: unknown, provider = "fake"): LlmClient & { calls: number } {
  const client = {
    provider,
    model: `${provider}-model`,
    calls: 0,
    async completeJson() {
      client.calls += 1;
      return answer === null ? null : { json: answer, provider, model: `${provider}-model`, usage: null };
    },
  };
  return client;
}

describe("avis non informatifs", () => {
  it("il faut deux signaux : un avis court seul n'est pas écarté", () => {
    const [short] = detectFakeReviews([review({ text: "Super, je recommande !" })]);
    assert.equal(short.suspicious, false);
  });

  it("court + même auteur à 5★ deux fois : écarté", () => {
    const flagged = detectFakeReviews([
      review({ author: "Client Pressé", text: "Top équipe" }),
      review({ author: "client pressé ", text: "Parfait, merci" }),
    ]);
    assert.deepEqual(
      flagged.map((r) => r.suspicious),
      [true, true],
    );
  });

  it("5★ sans aucun texte : deux signaux d'un coup", () => {
    assert.equal(detectFakeReviews([review({ text: "" })])[0].suspicious, true);
  });

  it("un avis négatif court n'est jamais écarté par l'auteur répété (seuls les 5★ comptent)", () => {
    const flagged = detectFakeReviews([review({ author: "X", rating: 1, text: "Nul" }), review({ author: "X", rating: 1, text: "Nul" })]);
    assert.deepEqual(
      flagged.map((r) => r.suspicious),
      [false, false],
    );
  });
});

describe("réputation", () => {
  it("plafonds de volume : 60 / 75 / 88 / 100", () => {
    assert.deepEqual([4, 9, 24, 25].map(reputationVolumeCap), [60, 75, 88, 100]);
    assert.equal(deriveReputationSnapshot(reviewsOf(4)).reputationScore, 60, "100 % positif sur 4 avis ne vaut pas 100");
  });

  it("bonus de constance au-delà de 50 avis authentiques", () => {
    const reviews = [...reviewsOf(57), ...reviewsOf(3, { rating: 2, text: "Prestation décevante, des cartons abîmés et une équipe pressée de partir." })];
    // 3 négatifs sur 60 = 95, +5 au-delà de 50 avis → 100
    assert.equal(deriveReputationSnapshot(reviews).reputationScore, 100);
  });

  it("aucun avis authentique : 50, neutre, et l'explication le dit", () => {
    const r = deriveReputationSnapshot([review({ text: "" })]);
    assert.equal(r.reputationScore, 50);
    assert.equal(r.suspiciousCount, 1);
    assert.match(r.explanation, /Aucun avis authentique/);
  });

  it("les avis négatifs font baisser la note en proportion", () => {
    const r = deriveReputationSnapshot([
      ...reviewsOf(10),
      ...reviewsOf(10, { rating: 1, text: "Retard important et casse sur plusieurs meubles, service client injoignable ensuite." }),
    ]);
    assert.equal(r.reputationScore, 50);
    assert.equal(r.negativeRatio, 0.5);
  });
});

describe("vigilance", () => {
  it("seuils par catégorie : < 1 % = 100, 1 à 3 % = 50, > 3 % = 0", () => {
    assert.equal(categoryScore(0, 50).score, 100);
    assert.equal(categoryScore(1, 200).score, 100);
    assert.equal(categoryScore(1, 100).score, 50);
    assert.equal(categoryScore(3, 100).score, 50);
    assert.equal(categoryScore(4, 100).score, 0);
  });

  it("un seul signalement de casse sur 20 avis coûte 30 % de l'axe : la casse pèse lourd", async () => {
    const reviews = [...reviewsOf(19), review({ rating: 3, text: "Correct mais une commode abîmée pendant le transport, dommage vraiment." })];
    const v = await deriveVigilanceSnapshot(reviews);
    const casse = v.categories.find((c) => c.id === "casse_degradation");
    assert.equal(casse?.score, 0);
    assert.equal(v.method, "keywords");
    // casse 0 × 0,3 ; l'avis est déjà classé, il ne compte pas aussi dans « autres » : 100 − 30
    assert.equal(v.vigilanceScore, 70);
  });

  it("sans avis négatif : 100", async () => {
    assert.equal((await deriveVigilanceSnapshot(reviewsOf(30))).vigilanceScore, 100);
  });

  it("la classification d'un modèle remplace l'heuristique quand elle est lisible", async () => {
    const reviews = [...reviewsOf(19), review({ rating: 3, text: "Correct mais une commode abîmée pendant le transport, dommage vraiment." })];
    const llm = fakeLlm({ reviews: [{ reviewNumber: 1, problems: [{ categoryId: "casse_degradation", quote: "une commode abîmée" }] }] });
    const v = await deriveVigilanceSnapshot(reviews, { llm: [llm] });
    assert.equal(v.method, "llm");
    assert.equal(v.categories.find((c) => c.id === "autres")?.score, 100, "le modèle ne range pas cet avis dans « autres »");
    assert.equal(v.vigilanceScore, 70);
  });

  it("la réponse du modèle est relue : catégorie inconnue, numéros hors bornes et doublons ignorés", () => {
    const concerns = [
      review({ rating: 1, text: "Deux cartons ont disparu pendant le trajet et personne ne répond à nos mails." }),
      review({ rating: 2, text: "Un miroir rayé à l'arrivée, aucune réponse du service client." }),
    ];
    const result = categoriesFromLlmAnswer(
      {
        reviews: [
          { reviewNumber: 1, problems: [{ categoryId: "vol", quote: "Deux cartons ont disparu" }, { categoryId: "vol", quote: "personne ne répond" }] },
          { reviewNumber: 1.5, problems: [{ categoryId: "vol", quote: "Deux cartons ont disparu" }] },
          { reviewNumber: 7, problems: [{ categoryId: "vol", quote: "Deux cartons ont disparu" }] },
          { reviewNumber: 2, problems: [{ categoryId: "inventee", quote: "Un miroir rayé" }] },
        ],
      },
      concerns,
      100,
    );
    assert.ok(result);
    assert.equal(result.categories.find((c) => c.id === "vol")?.reviewCount, 1);
    assert.equal(result.categories.some((c) => c.id === "inventee"), false);
    assert.equal(categoriesFromLlmAnswer({ autre: "chose" }, concerns, 100), null);
  });

  // Depuis le 08/12/2026 : défauts constatés sur une fiche réelle (compliments comptés
  // comme problèmes, récit en deux avis compté deux fois). Données fictives.
  it("un compliment n'est jamais une preuve : « Autres problèmes » ne lit que les avis ≤ 3★", () => {
    const compliment = review({ rating: 4, text: "Alice, Bruno et Chloé sont compétents, efficaces et sympathiques !" });
    const result = categoriesFromLlmAnswer(
      { reviews: [{ reviewNumber: 1, problems: [{ categoryId: "autres", quote: "sont compétents, efficaces et sympathiques" }] }] },
      [compliment],
      50,
    );
    assert.equal(result?.categories.find((c) => c.id === "autres")?.reviewCount, 0);
  });

  it("une citation qui n'est pas un passage de l'avis est refusée", () => {
    const casse = review({ rating: 1, text: "Le buffet est arrivé avec un pied cassé et personne ne répond." });
    const result = categoriesFromLlmAnswer(
      { reviews: [{ reviewNumber: 1, problems: [{ categoryId: "vol", quote: "deux cartons ont disparu pendant le transport" }] }] },
      [casse],
      50,
    );
    assert.equal(result?.categories.find((c) => c.id === "vol")?.reviewCount, 0);
    assert.equal(result?.rejectedQuotes, 1);
    assert.equal(quoteFoundInReview("« ...le buffet est arrive avec un pied casse... »", casse.text), true);
  });

  it("le classement avis par avis est conservé, avec le litige réglé signalé", async () => {
    const reviews = [...reviewsOf(40), review({ author: "Client Casse", rating: 2, text: "Le buffet est arrivé avec un pied cassé, mais ils ont remboursé la réparation." })];
    const llm = fakeLlm({ reviews: [{ reviewNumber: 1, problems: [{ categoryId: "casse_degradation", quote: "un pied cassé", resolved: true }] }] });
    const v = await deriveVigilanceSnapshot(reviews, { llm: [llm] });
    assert.deepEqual(v.reviewFindings?.map((f) => [f.author, f.problems]), [
      ["Client Casse", [{ categoryId: "casse_degradation", quote: "un pied cassé", resolved: true }]],
    ]);
  });

  it("un problème que le client dit réglé compte pour un demi-avis dans les seuils", () => {
    const casse = review({ rating: 1, text: "Le buffet est arrivé avec un pied cassé et personne ne répond." });
    const regle = review({ rating: 4, text: "Un meuble a été abîmé, mais ils ont tout réglé ensuite et m'ont dédommagé." });
    const answer = (resolved: boolean) => ({
      reviews: [
        { reviewNumber: 1, problems: [{ categoryId: "casse_degradation", quote: "un pied cassé" }] },
        { reviewNumber: 2, problems: [{ categoryId: "casse_degradation", quote: "Un meuble a été abîmé", resolved }] },
      ],
    });
    // 2 avis sur 60 = 3,3 % : 0. 1,5 avis sur 60 = 2,5 % : 50.
    assert.equal(categoriesFromLlmAnswer(answer(false), [casse, regle], 60)?.categories.find((c) => c.id === "casse_degradation")?.score, 0);
    const avecRegle = categoriesFromLlmAnswer(answer(true), [casse, regle], 60)?.categories.find((c) => c.id === "casse_degradation");
    assert.equal(avecRegle?.reviewCount, 2);
    assert.equal(avecRegle?.resolvedCount, 1);
    assert.equal(avecRegle?.score, 50);
    assert.equal(weightedProblemCount(3, 2), 2);
  });

  it("un récit publié en deux avis compte une fois ; le dénominateur reste le nombre d'avis", async () => {
    const partie1 = review({ author: "Paul Martin", rating: 1, text: "Le garde-meubles promis n'existait pas et on m'a facturé 300 € de plus pour le transport." });
    const partie2 = review({ author: "Jeanne Petit", rating: 1, text: "SUITE COMMENTAIRE MARTIN : ensuite on m'a encore demandé 180 euros pour récupérer mes meubles." });
    const merged = mergeContinuedReviews([partie2, partie1]);
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0]?.mergedAuthors, ["Paul Martin", "Jeanne Petit"]);
    const llm = fakeLlm({ reviews: [{ reviewNumber: 1, problems: [{ categoryId: "prix_modifie", quote: "on m'a facturé 300 € de plus" }] }] });
    const v = await deriveVigilanceSnapshot([...reviewsOf(41), partie1, partie2], { llm: [llm] });
    assert.equal(v.totalAuthenticReviews, 43);
    assert.equal(v.mergedReviews, 1);
    assert.equal(v.categories.find((c) => c.id === "prix_modifie")?.reviewCount, 1);
  });

  it("pas de fusion sans marque de suite, ni quand le rattachement est ambigu", () => {
    const a = review({ rating: 1, text: "Le garde-meubles promis n'existait pas, facturé 300 € de plus." });
    const b = review({ rating: 1, text: "Un miroir rayé à l'arrivée, aucune réponse du service client." });
    const suite = review({ rating: 1, text: "(suite) et toujours aucune nouvelle de mes meubles." });
    assert.equal(mergeContinuedReviews([a, b]).length, 2);
    assert.equal(mergeContinuedReviews([a, b, suite]).length, 3);
    assert.equal(mergeContinuedReviews([a, suite]).length, 1);
  });

  it("aucun modèle ne répond : on garde l'heuristique, sans erreur", async () => {
    const reviews = [...reviewsOf(19), review({ rating: 2, text: "Un carton disparu pendant le trajet, jamais retrouvé malgré nos relances." })];
    const v = await deriveVigilanceSnapshot(reviews, { llm: [fakeLlm(null), fakeLlm(null)] });
    assert.equal(v.method, "keywords");
    assert.equal(v.categories.find((c) => c.id === "vol")?.reviewCount, 1);
    // Depuis le 14/10/2026 : le repli est tracé.
    assert.equal(v.llmFallback, true);
    assert.equal(v.fallbackReason, "llm_failed: aucun modèle n'a répondu");
  });

  it("modèle qui lève (délai dépassé) : mots-clés, sans erreur, repli tracé", async () => {
    const reviews = [...reviewsOf(19), review({ rating: 2, text: "Un carton disparu pendant le trajet, jamais retrouvé malgré nos relances." })];
    const timeout: LlmClient = {
      provider: "lent",
      model: "lent",
      completeJson: async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    };
    const v = await deriveVigilanceSnapshot(reviews, { llm: [timeout] });
    assert.equal(v.method, "keywords");
    assert.equal(v.llmFallback, true);
  });

  it("sans modèle fourni : mots-clés, pas de repli compté", async () => {
    const reviews = [...reviewsOf(19), review({ rating: 2, text: "Un carton disparu pendant le trajet, jamais retrouvé malgré nos relances." })];
    const v = await deriveVigilanceSnapshot(reviews);
    assert.equal(v.llmFallback, false);
    assert.equal(v.fallbackReason, "no_llm_configured");
  });
});

describe("repli entre modèles", () => {
  it("le premier qui répond gagne ; un client qui lève est sauté", async () => {
    const thrower: LlmClient = {
      provider: "boom",
      model: "boom",
      async completeJson() {
        throw new Error("réseau");
      },
    };
    const silent = fakeLlm(null, "openai");
    const backup = fakeLlm({ ok: true }, "anthropic");
    const result = await completeJsonWithFallback([thrower, silent, backup], "consigne");
    assert.equal(result?.provider, "anthropic");
    assert.equal(silent.calls, 1);
    assert.equal(await completeJsonWithFallback([], "consigne"), null);
  });
});

// --- Correctif du 08/10/2026 : vigilance heuristique, sans modèle --------------------------

describe("vigilance heuristique (corrigée le 08/10/2026)", () => {
  const avis = (rating: number, text: string, author = `auteur-${Math.random()}`) => ({
    author,
    rating,
    text,
    relativeTime: "il y a 1 mois",
  });
  /** 99 avis 5★ neutres : un avis compté dans une catégorie = 1 % = « warning ». */
  const base = () =>
    Array.from({ length: 99 }, (_, i) =>
      avis(5, `Equipe ponctuelle et soigneuse, tout s'est tres bien passe du debut a la fin numero ${i}.`, `b${i}`),
    );
  const categorie = (id: string, reviews: ReturnType<typeof avis>[]) =>
    buildHeuristicVigilance(reviews).find((c) => c.id === id)!;

  it("un avis 4★ élogieux n'est pas un « autre problème »", () => {
    const r = [...base(), avis(4, "Tres bonne equipe, efficace et sympathique, je recommande sans hesiter a mes proches.")];
    assert.equal(categorie("autres", r).reviewCount, 0);
    assert.equal(categorie("autres", r).score, 100);
  });

  it("un avis négatif sans mot-clé reste un « autre problème »", () => {
    const r = [...base(), avis(2, "Experience decevante, je ne referai pas appel a cette entreprise pour mon prochain projet.")];
    assert.equal(categorie("autres", r).reviewCount, 1);
  });

  it("un avis négatif déjà classé n'est pas compté deux fois", () => {
    const r = [...base(), avis(1, "Ils ont casse ma table et la commode, aucune excuse ni dedommagement propose depuis.")];
    assert.equal(categorie("casse_degradation", r).reviewCount, 1);
    assert.equal(categorie("autres", r).reviewCount, 0);
  });

  it("« volume » n'est pas un vol", () => {
    const r = [
      ...base(),
      avis(4, "Le volume avait ete mal estime au depart mais l'equipe a su s'adapter rapidement."),
      avis(3, "Volumineux meubles demontes avec soin, un peu long mais correct dans l'ensemble au final."),
    ];
    assert.equal(categorie("vol", r).reviewCount, 0);
  });

  it("le vol est reconnu avec ou sans accent, au pluriel ou au féminin", () => {
    const r = [
      ...base(),
      avis(1, "Vol de bijoux pendant le demenagement, plainte deposee, aucune reponse de leur part."),
      avis(2, "Plusieurs objets voles dans les cartons, nous sommes tres decus de cette prestation."),
      avis(1, "Ma montre a ete volée et un carton est porté disparu depuis le jour du déménagement."),
      avis(2, "Des affaires DÉROBÉES dans le camion, je déconseille fortement cette entreprise à tous."),
    ];
    assert.equal(categorie("vol", r).reviewCount, 4);
  });
});

describe("vigilance : négations et expressions positives (14/10/2026)", () => {
  const incidents = (text: string) =>
    buildHeuristicVigilance([review({ rating: 4, text })])
      .filter((category) => category.reviewCount > 0)
      .map((category) => category.id);

  it("une tournure niée n'est pas un incident", () => {
    for (const text of [
      "Rien de cassé, équipe au top",
      "Aucun objet manquant à l'arrivée",
      "Sans casse et sans stress",
      "Rien n'a été abîmé malgré l'escalier",
      "Rien n’a été abîmé, apostrophe typographique comprise",
      "Jamais en retard, très pro",
      "Pas de casse, pas de retard",
    ]) {
      assert.deepEqual(incidents(text), [], text);
    }
  });

  it("une expression positive n'est pas un incident", () => {
    for (const text of [
      "Déménagement fait dans les délais",
      "Délais respectés, merci",
      "Au-delà de mes attentes",
      "Devis respecté au centime",
      "Tarif raisonnable pour la prestation",
    ]) {
      assert.deepEqual(incidents(text), [], text);
    }
  });

  it("« devis » ou « tarif » seuls ne sont plus des incidents ; un vrai incident compte toujours", () => {
    assert.deepEqual(incidents("J'ai demandé plusieurs devis, préparation du devis rapide"), []);
    assert.deepEqual(incidents("Un meuble cassé et deux heures de retard"), ["casse_degradation", "calendrier"]);
    assert.deepEqual(incidents("Rien de cassé mais un carton volé"), ["vol"]);
    assert.deepEqual(incidents("Surfacturation de 200 € à l'arrivée"), ["prix_modifie"]);
  });

  it("la neutralisation porte sur l'occurrence, pas sur tout l'avis", () => {
    const text = "pas de casse au depart, mais casse a l'arrivee";
    assert.equal(isNeutralisedOccurrence(text, text.indexOf("casse"), 5), true);
    assert.equal(isNeutralisedOccurrence(text, text.lastIndexOf("casse"), 5), false);
    assert.deepEqual(incidents("Pas de casse au départ, mais casse à l'arrivée"), ["casse_degradation"]);
  });
});

describe("vigilance : relecture des négations (15/10/2026)", () => {
  const incidents = (text: string) =>
    buildHeuristicVigilance([review({ rating: 4, text })])
      .filter((category) => category.reviewCount > 0)
      .map((category) => category.id);

  it("une négation n'absout pas un vrai incident", () => {
    const cases: Array<[string, string[]]> = [
      ["Pas de casse mais retard de trois heures", ["calendrier"]],
      ["Sans parler du retard de 4h", ["calendrier"]],
      ["Aucun professionnalisme meubles cassés", ["casse_degradation"]],
      ["Zéro respect retard énorme", ["calendrier"]],
      ["Pas de chance canapé abîmé", ["casse_degradation"]],
      ["Sans compter le supplément facturé", ["prix_modifie"]],
      ["pas content, carton cassé", ["casse_degradation"]],
      ["ne recommande pas, meuble cassé", ["casse_degradation"]],
      ["Rien de cassé. Par contre un carton manquant", ["vol"]],
    ];
    for (const [text, expected] of cases) assert.deepEqual(incidents(text), expected, text);
  });

  it("une expression positive contredite reste un incident", () => {
    assert.deepEqual(incidents("Le délai annoncé n'a pas été respecté"), ["calendrier"]);
    assert.deepEqual(incidents("Délais prévus largement dépassés"), ["calendrier"]);
    assert.deepEqual(incidents("Délai annoncé respecté, merci"), []);
  });
});

describe("vigilance sans avis (14/10/2026)", () => {
  it("aucun avis retenu = vigilance neutre 50, pas 100", async () => {
    const empty = await deriveVigilanceSnapshot([]);
    assert.equal(empty.vigilanceScore, VIGILANCE_NO_REVIEWS_SCORE);
    assert.equal(empty.vigilanceScore, 50);
    assert.equal(empty.noReviews, true);
    // Que des avis écartés (5★ sans texte, deux signaux) : rien de retenu non plus.
    const onlySuspicious = await deriveVigilanceSnapshot([review({ text: "" }), review({ text: "" })]);
    assert.equal(onlySuspicious.vigilanceScore, 50);
    const withReviews = await deriveVigilanceSnapshot(reviewsOf(30));
    assert.equal(withReviews.vigilanceScore, 100);
    assert.equal(withReviews.noReviews, false);
  });
});
