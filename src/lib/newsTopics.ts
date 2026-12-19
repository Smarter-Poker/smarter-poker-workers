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

const RULES: Array<[NewsTopic, RegExp]> = [
  ['legal', /\b(sues?|sued|lawsuits?|court|judge|indict\w*|legal(ly|i[sz]\w+)?|legislat\w+|lawmakers?|senate bill|regulat\w+|banned?|arrest\w*|charged|guilty|sentenced|fraud|tax(es)?|prediction markets?)\b/i],
  ['strategy', /\b(strategy|GTO\b(?! lab)|solver|hero call|bluff(s|ing)?|how to (play|beat|win)|hand (analysis|review|of the week)|preflop|3-?bet\w*|bankroll|tips|coaching|bootcamp|explained)\b/i],
  ['online', /\b(online|pokerstars|ggpoker|888(poker)?|partypoker(?! tour)|wpt global|wsop online|betmgm|betrivers|fanduel|acr|americas cardroom|rakeback|scoop|wcoop|micromillions|clubgg|phenom)\b/i],
  ['results', /\b(wins?|won|winners?|victory|victorious|champions? crowned|crowned|claims?|captures?|takes? down|triumphs?|bags? (first|title)|ships?|results?|ends? .*drought|bracelets? for|second bracelets?|eighth bracelet|bracelet number)\b/i],
  ['tournament', /\b(wsop|wpt|ept|mspt|rgps|apt|triton|main event|final table|final (seven|eight|nine|\d+)|high roller|schedule|festival|series|championship|tour|day \d|poy|registration|guarantee[ds]?|gtd|bubble)\b/i],
  ['industry', /\b(casino|card ?room|poker room|opens?|opening|acquir\w+|merger|revenue|launch\w*|partner\w*|hires?|ceo|venue|announces?)\b/i],
  ['players', /\b(podcast|interview\w*|talks?|life|says|accus\w+|calls out|responds?|statement|hall of fame|hof|remember\w*|dies|passes away|documentary|vlog)\b/i],
];

export function topicFromHeadline(title: string, sourceCategory = 'news'): NewsTopic {
  for (const [topic, rule] of RULES) if (rule.test(title)) return topic;
  return isNewsTopic(sourceCategory) ? sourceCategory : 'news';
}

export function isNewsTopic(value: unknown): value is NewsTopic {
  return typeof value === 'string' && (NEWS_TOPICS as readonly string[]).includes(value);
}
