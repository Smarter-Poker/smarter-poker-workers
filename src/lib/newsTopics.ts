/**
 * What a news story is about, from its headline.
 *
 * WHY (2026-12-18). A story took its SOURCE's category, so everything from
 * PokerNews, CardPlayer and Poker.org was "news" (80 of the newest 100) and
 * every topic a reader might pick was empty. The topic belongs to the story.
 *
 * 'tournament', 'strategy', 'industry' and 'news' are the names the site
 * already used; 'results', 'online', 'legal' and 'players' are new.
 */
export const NEWS_TOPICS = ['results', 'tournament', 'online', 'legal', 'strategy', 'players', 'industry', 'news'] as const;
export type NewsTopic = (typeof NEWS_TOPICS)[number];

/** Somebody took something: the headline's verb, then what was taken. */
const WON = /\b(wins?|won|winning|victory|victorious|triumphs?|crowned|captures?|seizes?|claims?|takes? down|tops|banks|ships?|scores?|outlasts|edges past|holds off|dominates|locks up|goes wire to wire|reigns)\b/i;
const PRIZE = /\b(title|bracelets?|rings?|troph(y|ies)|main event|high roller|final table|championship|open|bounty|monster stack|colossus|event|tournament|invitational|festival|classic|million(aire)?|\$[\d.,]+[km]?|tour|series|circuit|heads-?up)\b/i;

const RULES: Array<[NewsTopic, RegExp]> = [
  ['legal', /\b(sues?|sued|lawsuits?|court|judge|verdict|testif\w+|taking the stand|criminal|prison|kidnapp\w+|indict\w*|legal(ly|i[sz]\w+)?|legislat\w+|lawmakers?|senat(e|or)|voters?|ballot|regulat\w+|fines?|bans?|banned|ban\b|arrest\w*|charged|guilty|sentenced|fraud|tax(es)?|assets remain frozen|prediction markets?|kalshi|polymarket)\b/i],
  ['strategy', /\b(strategy|GTO\b(?! lab)|solver|hero call|(?<!council )bluff(s|ing)?|how to (play|beat|win)(?! the queues)|hand (analysis|review|of the week)|preflop|3-?bet\w*|bankroll|poker tips|coaching|training sites?|bootcamp|calling vs\.? folding|how should you|can you fold|sunk cost|aspects of poker)\b/i],
  ['online', /\b(online|pokerstars(?! (open|live|ept))|ggpoker|888(poker)?(?! live)|partypoker(?! tour)|wpt global|coinpoker|stake poker|clubs poker|betmgm|betrivers|fanduel|acr|americas cardroom|rakeback|cashback|no deposit|scoop|wcoop|micromillions|clubgg|phenom|jurojin|multi-?tabling)\b/i],
  ['tournament', /\b(wsop[ec]?|wpt|ept|mspt|rgps|apt|pgt|triton|main event|final table|final (seven|eight|nine|\d+)|high roller|schedule|festival|series|championship|poker tour|circuit|day \d|poy|registration|guarantee[ds]?|gtd|bubble|satellites?|aussie millions|poker masters|poker open|kicks off|bracelets?)\b/i],
  ['players', /\b(podcast|interview\w*|talks?|life|says|predicts|accus\w+|allegations|calls (out|for)|responds?|statement|hall of fame|hof|remember\w*|dies|passes away|documentary|vlog|legends?|ambassador|negreanu|hellmuth|ivey|dwan|keating|kabrhel|antonius|rampage|airball)\b/i],
  ['industry', /\b(casinos?|card ?(room|club)|poker room|opens?|opening|acquir\w+|merger|revenue|launch\w*|partner\w*|hires?|director|ceo|workers|venue|announces?|sportsbooks?|jackpot)\b/i],
];

export function topicFromHeadline(title: string, sourceCategory = 'news'): NewsTopic {
  // "Event #24: $300 Progressive Bounty NLH": MSPT's own event pages.
  if (/^event #?\d+/i.test(title)) return 'tournament';
  if (WON.test(title) && PRIZE.test(title) && !/\b(how to|ways to|chance|choose your|package|could|must be won|sues?|lawsuit|court)\b/i.test(title)) return 'results';
  for (const [topic, rule] of RULES) if (rule.test(title)) return topic;
  return isNewsTopic(sourceCategory) ? sourceCategory : 'news';
}

export function isNewsTopic(value: unknown): value is NewsTopic {
  return typeof value === 'string' && (NEWS_TOPICS as readonly string[]).includes(value);
}
