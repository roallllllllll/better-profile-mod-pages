// Ranks and players: the badges of player lists ("ranks", "allbadges"), the smurf mark's totals ("meta"), the party
// marks ("party", kept for the post-game screen: "pkeep" / "pmarks") and one player's profile ("profile", with the leaderboard place).
//
// sitekit.js knows the seasons (which one runs, how rank points scale). A badge is sent as one number. Jobs with sz=1
// come from builds that understand seasons: 1000 is added for a player without a ranked match this season, meaning the
// badge is from the previous one. With sz=2 the current season's ranked winning run is added too, times 10000. Builds
// without sz receive the bare badge.

var HOUR_MS = 3600 * 1000;
// what is kept about a player lasts this long
var PLAYER_KEEP_MS = 60 * DAY_MS;
var PARTY_KEEP_MS = 6 * HOUR_MS;

function currentSeason() { return BPMSite.seasonOfTime(Date.now() / 1000); }

// ===== one player's kept data =====
// Loaded players are saved in the browser (some hundred bytes apiece) and appear immediately on the next request, a
// restart of the game included.

var STORE_PREFIX = "bpm_player_", BADGE_PREFIX = "bpm_badge_", HISTORY_PREFIX = "bpm_rh_", PARTY_PREFIX = "bpm_party3_";

// (also read by matchdata.js)
function stored(acc) { return Kept.young(STORE_PREFIX + acc, PLAYER_KEEP_MS); }

function store(acc, entry) {
	entry.at = Date.now();
	Kept.save(STORE_PREFIX + acc, entry);
}

// [badge (tier * 10 + subrank, 0 = no rank), time looked up, 1 when from an earlier season, ranked win streak, start of
// the match the streak ends with (0 unknown)]. Entries without the flag were kept before seasons were known.
// One whose match is from before the current season is an earlier season's, whatever the flag said when it was kept
function storedBadge(acc) {
	var entry = Kept.young(BADGE_PREFIX + acc, PLAYER_KEEP_MS, 1);
	if (entry && entry[4] > 0 && entry[4] < currentSeason().start) entry[2] = 1;
	return entry;
}

function storeBadge(acc, badge, old, streak, since) {
	Kept.save(BADGE_PREFIX + acc, [badge, Date.now(), old ? 1 : 0, streak || 0, since || 0]);
}

// Ranked matches of a player, oldest to newest, read by climb.html from this storage to draw the chart:
// { at, p: [[start time, badge after it, rank points from it], ...] }. At around 20 bytes per match this is the largest
// saved item, so it is limited to the HISTORY_MAX players seen last.
var HISTORY_MAX = 40;

function storedHistory(acc) { return Kept.young(HISTORY_PREFIX + acc, PLAYER_KEEP_MS); }

function storeHistory(acc, points) {
	var others = Kept.suffixes(HISTORY_PREFIX).filter(function (account) { return account !== String(acc); });
	var spare = others.length - HISTORY_MAX + 1;
	if (spare > 0) {
		var seen = {};
		others.forEach(function (account) {
			var entry = storedHistory(account);
			seen[account] = entry ? entry.at : 0;
		});
		others.sort(function (a, b) { return seen[a] - seen[b]; }).slice(0, spare)
			.forEach(function (account) { Kept.remove(HISTORY_PREFIX + account); });
	}
	Kept.save(HISTORY_PREFIX + acc, { at: Date.now(), p: points });
}

// occasionally clear out saved players, badges, histories and line-ups that haven't been used for long
function prune() {
	var kinds = [[STORE_PREFIX, stored], [BADGE_PREFIX, storedBadge], [HISTORY_PREFIX, storedHistory],
		[PARTY_PREFIX, function (lineup) { return Kept.young(PARTY_PREFIX + lineup, PARTY_KEEP_MS); }],
		// (deadlock-api has those matches long before)
		[RESULT_PREFIX, function (acc) { return Kept.young(RESULT_PREFIX + acc, 7 * DAY_MS); }]];
	kinds.forEach(function (kind) {
		Kept.suffixes(kind[0]).filter(function (name) { return !kind[1](name); })
			.forEach(function (name) { Kept.remove(kind[0] + name); });
	});
}

function pruneSometimes() {
	if (Math.random() < 0.05) prune();
}

// ===== a /rank answer =====

var OLD_SEASON = 1000, STREAK = 10000;

// ranked winning run including the newest ranked match: one more than before it if that match was won
function winStreak(answer) {
	var match = (answer && answer.last_match) || {};
	var before = match.player_rank_initial_win_streak;
	if (typeof before !== "number" || !(match.player_rank_desired_progress_change > 0)) return 0;
	return Math.min(99, before + 1);
}

// whether the badge is from before the current season
function oldSeason(answer) {
	if (!answer || !(answer.badge > 0) || !answer.last_match) return false;
	var start = answer.last_match.start_time;
	return Boolean(start) && start < currentSeason().start;
}

// (build 137) /rank takes the rank of a player's newest match, and fills a match's rank data a while after it: until
// then the answer is badge 0 with every rank field of last_match null, which read as unranked
function rankPending(answer) {
	var match = answer && answer.last_match;
	if (!match || answer.badge > 0) return false;
	return ["final_flat_progress", "initial_flat_progress", "desired_progress_change"]
		.every(function (field) { return match["player_rank_" + field] == null; });
}

// a pending answer with the last known badge in place
function assumed(answer, badge, old, streak, since) {
	return Object.assign({}, answer, { badge: badge, pending: 1, keptOld: old, keptStreak: streak, keptSince: since });
}

// the badge of the newest ranked match in the player's match history, kept; the answer as it is without one. A failed
// request says nothing about the rank: the answer comes back marked lost: 1 (404: no history, which is an answer)
function fromHistory(answer) {
	return BPMSite.askData("/v1/players/" + answer.account_id + "/match-history", "rank").then(function (matches) {
		var newest = (matches || []).filter(function (match) {
			return match.match_mode == 4 && match.ranked_display_badge > 0 && match.start_time;
		}).sort(function (a, b) { return b.start_time - a.start_time; })[0];
		if (!newest) return answer;
		var start = newest.start_time, old = start < currentSeason().start;
		storeBadge(answer.account_id, newest.ranked_display_badge, old, 0, start);
		return Object.assign(assumed(answer, newest.ranked_display_badge, old, 0, start), { last_match: { start_time: start } });
	}).catch(function (error) {
		return /HTTP 404/.test(String(error)) ? answer : Object.assign({}, answer, { lost: 1 });
	});
}

// Answers with pending rank data keep the last known badge: the stored one, else the newest ranked match's in the match
// history. keptOnly (1.98 rebuild 4, also called by matchdata.js): no history asks; a player who would need one comes back
// marked ask: 1
function rankFix(list, keptOnly) {
	return Promise.all((list || []).map(function (answer) {
		answer = BPMSite.lostRank(answer);
		if (!rankPending(answer)) return answer;
		var kept = storedBadge(answer.account_id);
		if (kept && kept[0] > 0) return assumed(answer, kept[0], kept[2] !== 0, kept[3] || 0, kept[4] || 0);
		return keptOnly ? Object.assign({}, answer, { ask: 1 }) : fromHistory(answer);
	}));
}

// ===== badge codes =====

// Results the mod read off the post-game scoreboard ("results"; until rebuild 119 the profile job's res), kept per player
// as [id, start, mode, game mode, won]. They
// count in the streaks only, never in the match lists: a row the game or deadlock-api has for the match replaces it
var RESULT_PREFIX = "bpm_pv_res_";
function sameGame(a, b) { return (a.id > 0 && a.id === b.id) || Math.abs(a.start - b.start) <= 180; }
function keptResults(acc) {
	var rows;
	try { rows = JSON.parse(BPMSite.text(RESULT_PREFIX + acc)).d; } catch (nothing) { }
	return Array.isArray(rows) ? rows : [];
}
// true when one of them is new
function storeResults(acc, sent) {
	if (!isNumber(acc) || !Array.isArray(sent)) return false;
	var rows = keptResults(acc), before = rows.length;
	sent.forEach(function (one) {
		if (!Array.isArray(one) || one.length < 5 || !(one[1] > 0)) return;
		var had = rows.some(function (row) { return sameGame({ id: row[0], start: row[1] }, { id: one[0], start: one[1] }); });
		if (!had) rows.push(one.slice(0, 5).map(Number));
	});
	if (rows.length === before) return false;
	BPMSite.put(RESULT_PREFIX + acc, JSON.stringify({ at: Date.now(), d: rows.slice(-10) }));
	return true;
}
// Whose matches this storage got news of, for the game's other screens ("allbadges" tells them): { at, m: { acc: ms } }
var FRESH_KEY = "bpm_fresh", FRESH_MOST = 60;
function freshPlayers() {
	var kept = Kept.young(FRESH_KEY, DAY_MS);
	return (kept && kept.m) || {};
}
// (at: the time to note instead of now; a later one already noted stays)
function noteFresh(accs, at) {
	if (!accs.length) return;
	var now = Date.now(), all = freshPlayers(), out = {};
	accs.forEach(function (acc) { all[acc] = Math.max(all[acc] || 0, at || now); });
	Object.keys(all).sort(function (a, b) { return all[b] - all[a]; }).slice(0, FRESH_MOST).forEach(function (acc) { out[acc] = all[acc]; });
	Kept.save(FRESH_KEY, { at: now, m: out });
}
// the kept results no row of `have` ([{ id, start }]) stands for
function newResults(acc, have) {
	return keptResults(acc).filter(function (row) {
		return !have.some(function (other) { return sameGame({ id: row[0], start: row[1] }, other); });
	});
}

// (2.00 task 7.2) deadlock-api's ranked streak ends with its latest ranked match (started at since); the ranked matches
// the game kept that are newer than that (deadlock-api lacks them, or not yet) go on top: a loss restarts the count
function gameStreak(acc, streak, since) {
	if (!(since > 0)) return streak;
	// [id, hero, start, length, mode (4 ranked), game mode (1 normal), win (2 Not Scored), souls]
	var own = BPMRecord.ownMatches(acc);
	var scored = newResults(acc, own.map(function (row) { return { id: row[0], start: row[2] }; })).map(function (row) {
		return [row[0], 0, row[1], 0, row[2], row[3], row[4]];
	});
	var newer = own.concat(scored).filter(function (row) {
		return row[2] > since + 180 && row[4] === 4 && row[5] === 1 && row[6] !== 2;
	}).sort(function (a, b) { return b[2] - a[2]; });
	var lost = newer.findIndex(function (row) { return !row[6]; });
	return Math.min(99, lost < 0 ? streak + newer.length : lost);
}

// the badge as a job gets it: an earlier season's badge + OLD_SEASON when the job's sz knows seasons, else with sz >= 2
// the streak on top
function badgeFor(job, badge, old, streak) {
	var knows = Number(job.P.get("sz")) || 0;
	var marked = knows > 0 && badge > 0;
	if (marked && old) return badge + OLD_SEASON;
	return marked && knows >= 2 && streak > 0 ? badge + STREAK * streak : badge;
}

// a kept entry as a job gets it
function keptCode(job, acc, entry) {
	return badgeFor(job, entry[0], entry[2] !== 0, gameStreak(acc, entry[3] || 0, entry[4]));
}

// ===== jobs: badges =====

// what an answer says about the player's badge
function reading(answer) {
	if (answer.pending) return { badge: answer.badge, old: answer.keptOld, streak: answer.keptStreak, since: answer.keptSince };
	return {
		badge: typeof answer.badge === "number" ? answer.badge : 0,
		old: oldSeason(answer),
		streak: winStreak(answer),
		since: answer.last_match && answer.last_match.start_time
	};
}

// fetches the badges of accs from deadlock-api, saves them, reports the ones that differ from sent and finishes the job
function freshRanks(job, accs, sent) {
	BPMSite.askData("/v1/players/rank?account_ids=" + accs.join(","), "rank").then(function (list) {
		return rankFix(list);
	}).then(function (list) {
		var changed = {};
		list.forEach(function (answer) {
			if (answer.lost) return;
			var acc = answer.account_id, now = reading(answer);
			if (!answer.pending) storeBadge(acc, now.badge, now.old, now.streak, now.since);
			var code = badgeFor(job, now.badge, now.old, gameStreak(acc, now.streak, now.since));
			if (sent[acc] !== code) changed[acc] = code;
		});
		job.sendMap("r", changed, 1);
	}).catch(function (error) { job.fail(error); });
}

// badges for a group of players: saved ones are answered immediately, changes follow
jobs.ranks = function (job) {
	var accs = job.accounts(), known = {};
	accs.forEach(function (acc) {
		var entry = storedBadge(acc);
		if (entry) known[acc] = keptCode(job, acc, entry);
	});
	var shown = Object.keys(known).length > 0;
	shown ? job.sendMap("r", known, 0) : job.send({ k: "open" }, 0);
	freshRanks(job, accs, known);
	pruneSometimes();
};

// Everything saved, newest viewed first, sent as lists of "account:badge:minutes old", so a freshly started game screen
// has all badges from the outset. A since time limits it to lookups made after it, which is how one screen picks up what
// the others found. The accounts listed in accs are fetched again. Only what the game can use goes out (bpm_core.js
// BADGE_HIDE_AFTER, BADGES_KEPT): the fresh ones wait behind the list, 250 ms a title.
var LIST_DAYS = 7, LIST_MOST = 600;

jobs.allbadges = function (job) {
	var now = Date.now(), since = Number(job.P.get("since")) || 0, accs = job.accounts();
	// builds that have settings (sz=2) receive them together with the badges
	if (Number(job.P.get("sz")) >= 2) job.sendSplit(cfgMessage(storedCfg()), CFG_MAPS, 0);
	// (a minute more than asked, in case an answer got lost: the mod goes by the time, so twice does no harm)
	var fresh = freshPlayers(), news = {};
	Object.keys(fresh).forEach(function (acc) { if (since && fresh[acc] >= since - 60000) news[acc] = fresh[acc]; });
	job.sendMap("news", news, 0);
	var badges = [];
	Kept.suffixes(BADGE_PREFIX).forEach(function (acc) {
		var entry = storedBadge(acc);
		if (!entry || entry[1] < since || now - entry[1] >= LIST_DAYS * DAY_MS) return;
		var age = now - entry[1];
		// (lacking a season flag it is reported as old, so it gets fetched again shortly)
		badges.push({ acc: acc, code: keptCode(job, acc, entry), age: entry.length > 2 ? age : Math.max(age, 4 * HOUR_MS) });
	});
	badges.sort(function (a, b) { return a.age - b.age; });
	badges = badges.slice(0, LIST_MOST);
	var known = {};
	var texts = badges.map(function (badge) {
		known[badge.acc] = badge.code;
		return [badge.acc, badge.code, Math.floor(badge.age / 60000)].join(":");
	});
	var lists = pack(texts, MAX_MESSAGE + 1, function (text) { return text.length + 1; });
	lists.forEach(function (list, n) {
		job.send({ k: "ranks", d: list.join(",") }, !accs.length && n === lists.length - 1 ? 1 : 0);
	});
	if (accs.length) freshRanks(job, accs, known);
	else if (!lists.length) job.done();
};

// one request for the games and wins of many players, used by the match's smurf mark: account -> [games, wins]
jobs.meta = function (job) {
	var accs = job.accounts();
	if (!accs.length) return job.done();
	job.send({ k: "open" }, 0);
	function deliver(rows) {
		var out = accs.reduce(function (map, acc) {
			var own = (rows || []).filter(function (row) { return String(row.account_id) === acc; });
			map[acc] = heroTotals(own).slice(0, 2);
			return map;
		}, {});
		job.sendMap("m", out, 1);
	}
	var query = ["account_ids=" + accs.join(), "game_mode=normal"].join("&");
	BPMSite.askData("/v1/players/hero-stats?" + query, "meta").then(deliver).catch(job.fail.bind(job));
};

// ===== party =====
// Party guess for one team: Steam friends, directly or via other friends, probably queued together (the same rule
// deadlock-api applies), and likewise players who have partied before. Returns the groups of at least two, each a list
// of accounts.

// sides: { account: side }; profiles: deadlock-api's Steam profiles; pairs: [a, b] known to party
function friendGroups(profiles, sides, pairs) {
	var links = {};
	Object.keys(sides).forEach(function (acc) { links[acc] = []; });
	function join(a, b) {
		if (a === b || !sides[a] || sides[a] !== sides[b]) return;
		links[a].push(b);
		links[b].push(a);
	}
	profiles.forEach(function (profile) {
		(profile.friends || []).forEach(function (friend) {
			join(String(profile.account_id), String(friend.account_id));
		});
	});
	(pairs || []).forEach(function (pair) { join(String(pair[0]), String(pair[1])); });
	var taken = {}, groups = [];
	Object.keys(links).forEach(function (first) {
		if (taken[first]) return;
		var group = [first];
		taken[first] = true;
		// (the group grows while it is walked)
		for (var n = 0; n < group.length; n++) {
			links[group[n]].forEach(function (next) {
				if (taken[next]) return;
				taken[next] = true;
				group.push(next);
			});
		}
		if (group.length > 1) groups.push(group.sort());
	});
	return groups.sort(function (a, b) { return a[0] < b[0] ? -1 : 1; });
}

// A ranked match has parties of two at most, so each account is in one pair at most: pairs of Steam friends before
// estimated ones, then the lower chance of a stranger being on the team that often. pairs: [a, b, Steam friends, chance];
// none yet (the first answer): only the friends who have no other friend there, so no icon moves afterwards
function duoGroups(profiles, sides, pairs) {
	var links = {}, count = {};
	function link(a, b, friend, chance) {
		if (a === b || !sides[a] || sides[a] !== sides[b]) return;
		var both = [a, b].sort(), key = both.join();
		var one = links[key] || (links[key] = { key: key, both: both, friend: false, chance: 1 });
		one.friend = one.friend || friend;
		if (chance < one.chance) one.chance = chance;
	}
	profiles.forEach(function (profile) {
		(profile.friends || []).forEach(function (friend) {
			link(String(profile.account_id), String(friend.account_id), true);
		});
	});
	(pairs || []).forEach(function (pair) { link(String(pair[0]), String(pair[1]), pair[2], pair[3]); });
	var all = Object.keys(links).map(function (key) { return links[key]; });
	all.forEach(function (one) {
		one.both.forEach(function (acc) { count[acc] = (count[acc] || 0) + 1; });
	});
	if (!pairs) all = all.filter(function (one) { return count[one.both[0]] === 1 && count[one.both[1]] === 1; });
	all.sort(function (x, y) { return y.friend - x.friend || x.chance - y.chance || (x.key < y.key ? -1 : 1); });
	var taken = {};
	return all.filter(function (one) {
		if (taken[one.both[0]] || taken[one.both[1]]) return false;
		taken[one.both[0]] = taken[one.both[1]] = true;
		return true;
	}).map(function (one) { return one.both; }).sort(function (a, b) { return a[0] < b[0] ? -1 : 1; });
}

// Who a player was in a party with, as the Teammates tab counts it, kept 6 h per player: deadlock-api's same_party
// mates (build 153: one party game together on record is enough) and, for every player, those sitekit.js likelyMates
// counts. Steam friends are paired by friendGroups / duoGroups. { m: the mates, f: the same_party ones (Steam friends),
// c: account -> chance (sitekit.js likelyMates), for duoGroups }
var PH_PREFIX = "bpm_ph5_", PH_MIN = 1, PH_WORKERS = 3;

function partyMates(acc) {
	var cached = Kept.young(PH_PREFIX + acc, PARTY_KEEP_MS);
	if (cached && Array.isArray(cached.m)) return Promise.resolve(cached);

	function ask(route, query) { return BPMSite.askData("/v1/players/" + acc + "/" + route + "?" + query, "ph"); }

	// (1.98 rebuild 4: an account without party data skips the party ask for 3 days. Flag shared with matchdata.js
	// partyList: no same_party row at all, 1 game, all time)
	var flag = BPMSite.recallEntry("bpm_pv_spe2_" + acc, 3 * DAY_MS), noData = Boolean(flag) && flag.d === 1;
	var party = noData ? Promise.resolve([]) : ask("mate-stats", "same_party=true&min_matches_played=" + PH_MIN);
	var all = ask("mate-stats", "min_matches_played=" + BPMSite.MATE_MIN);
	return Promise.all([party, all]).then(function (both) {
		var known = {}, chances = {};
		(both[0] || []).forEach(function (mate) { if (mate && mate.matches_played >= PH_MIN) known[mate.mate_id] = 1; });
		if (!noData && !(both[0] || []).length) BPMSite.rememberEntry("bpm_pv_spe2_" + acc, { d: 1 });
		return BPMSite.likelyMates(both[1], known, function () {
			return ask("enemy-stats", "min_matches_played=1");
		}, chances).then(function (likely) {
			var flagged = Object.keys(known);
			var found = { at: Date.now(), m: flagged.concat(likely.map(String)), f: flagged, c: chances };
			Kept.save(PH_PREFIX + acc, found);
			return found;
		});
	});
}

// the party history of a line-up, a few players asked at a time. Resolves { e: [a, b, Steam friends, chance] pairs on
// the same side, n: players answered, f: players failed, d: players with any party mates on record }
function partyHistory(sides) {
	var waiting = Object.keys(sides), found = { e: [], n: 0, f: 0, d: 0 };

	function take(acc, mates) {
		found.n += 1;
		if (mates.m.length) found.d += 1;
		mates.m.forEach(function (mate) {
			if (mate !== acc && sides[mate] === sides[acc]) found.e.push([acc, mate, mates.f.indexOf(mate) >= 0, mates.c[mate]]);
		});
	}

	function work() {
		var acc = waiting.shift();
		if (acc === undefined) return Promise.resolve();
		return partyMates(acc).then(function (mates) { take(acc, mates); }, function () { found.f += 1; }).then(work);
	}

	var workers = Array.from({ length: PH_WORKERS }, work);
	return Promise.all(workers).then(function () { return found; });
}

// { account: "f" | "e" }, a player of both lists counting as a friend
function sidesOf(friends, enemies) {
	var sides = {};
	[["e", enemies], ["f", friends]].forEach(function (team) {
		team[1].forEach(function (acc) { sides[acc] = team[0]; });
	});
	return sides;
}

function lineupKey(teams) {
	return PARTY_PREFIX + teams.map(function (team) { return team.slice().sort().join("."); }).join("_");
}

// Steam's profiles of the line-up, sent as stage 1 the moment they are there
function steamStage(job, sides, group) {
	var path = "/v1/players/steam?account_ids=" + Object.keys(sides).sort().join();
	return BPMSite.askData(path).then(function (answer) {
		var profiles = answer || [];
		job.send({ k: "groups", d: group(profiles, sides), st: 1 }, 0);
		return { profiles: profiles };
	}).catch(function (error) { return { lost: String(error) }; });
}

// Party marks of a match (f / e: the two teams' accounts). The same line-up is answered from storage for a few hours.
// Build 119: two stages: Steam friends first (st 1), then with the pairs from the party history (st 2), which takes longer
// rk=1: a ranked match, pairs only (duoGroups), kept apart from the same line-up's other answer
// mp: the own party as the game marks it (2.00 task 10.4): one group as it is, its players left out of the rest, so
// nothing is asked about their party history and nobody else joins them
jobs.party = function (job) {
	var teams = ["f", "e"].map(function (name) { return job.accounts(name); });
	var sides = sidesOf(teams[0], teams[1]);
	function marks(groups, more) { job.send(Object.assign({ k: "groups", d: groups }, more), more && more.st === 1 ? 0 : 1); }
	if (!Object.keys(sides).length) return marks([]);
	var ranked = job.P.get("rk") === "1", group = ranked ? duoGroups : friendGroups;
	var mine = job.accounts("mp").filter(function (acc) { return sides[acc]; }).sort(), rest = Object.assign({}, sides);
	if (mine.length < 2) mine = [];
	mine.forEach(function (acc) { delete rest[acc]; });
	function withMine(profiles, among, pairs) {
		var groups = group(profiles, among, pairs);
		return mine.length ? groups.concat([mine]).sort(function (a, b) { return a[0] < b[0] ? -1 : 1; }) : groups;
	}
	var key = lineupKey(teams) + (ranked ? "_r" : "") + (mine.length ? "_p" + mine.join(".") : "");
	var cached = Kept.young(key, PARTY_KEEP_MS);
	if (cached) return marks(cached.g);
	if (!Object.keys(rest).length) return marks([mine]);
	job.send({ k: "open" }, 0);
	steamStage(job, rest, withMine).then(function (steam) {
		return partyHistory(rest).then(function (history) {
			if (!steam.profiles && !history.n) return job.fail(steam.lost || "no answer");
			var groups = withMine(steam.profiles || [], rest, history.e);
			// (kept only when both stages answered: a failed one is asked again next time)
			if (steam.profiles && !history.f) Kept.save(key, { at: Date.now(), g: groups });
			marks(groups, { st: 2, ph: history.e.length, pn: history.n, pf: history.f, pd: history.d });
		});
	});
};

// The marks the mod showed in a match's player list, for its post-game screen (another screen of the game, which only
// shares this storage): { at, l: [{ a: line-up, m: { account: [color number, party size] }, b, k: match type, t: ms last
// saved during the match }] }, newest first.
var MARKS_KEY = "bpm_pmarks", MARKS_KEPT = 10;
// the type of the latest match, for the profile opened in it (link-saved.js cfgMessage)
var KIND_KEY = "bpm_mkind", KIND_KEEP_MS = 90 * 60 * 1000;

function keptKind() {
	var kept = Kept.young(KIND_KEY, KIND_KEEP_MS);
	return (kept && kept.k) || "";
}

function keptMarks() {
	var kept = Kept.young(MARKS_KEY, PARTY_KEEP_MS);
	return (kept && kept.l) || [];
}

// match type -> [mode, game mode]
var MODES_OF_KIND = { ranked: [4, 1], unranked: [1, 1], brawl: [1, 4] };

jobs.pkeep = function (job) {
	var line = job.accounts("a").sort(), marks = {};
	String(job.P.get("m") || "").split(",").forEach(function (mark) {
		var part = mark.split(".");
		if (part.length === 3) marks[part[0]] = [Number(part[1]), Number(part[2])];
	});
	// (2.00 tasks 9.2, 10.3: b the pre-match screen's badges, k the match type, for the screens that don't see them)
	var badges = {};
	String(job.P.get("b") || "").split(",").forEach(function (one) {
		var part = one.split(".");
		if (part.length === 2) badges[part[0]] = Number(part[1]);
	});
	var kind = MODES_OF_KIND[job.P.get("k")] ? job.P.get("k") : "";
	function sameLine(match) { return match.a.join() === line.join(); }
	var before = keptMarks().filter(sameLine)[0] || {}, others = keptMarks().filter(function (match) { return !sameLine(match); });
	var entry = { a: line, m: marks, b: badges, k: kind || before.k, t: kind ? Date.now() : before.t };
	Kept.save(MARKS_KEY, { at: Date.now(), l: [entry].concat(others).slice(0, MARKS_KEPT) });
	if (kind) Kept.save(KIND_KEY, { at: Date.now(), k: kind });
	job.done();
};

// The accounts asked about (one team) are a match's when all but one at most are in its line-up (at least 4)
jobs.pmarks = function (job) {
	var accs = job.accounts(), need = Math.max(4, accs.length - 1), out = {};
	var match = keptMarks().filter(function (kept) {
		return accs.filter(function (acc) { return kept.a.indexOf(acc) >= 0; }).length >= need;
	})[0];
	var badges = {};
	accs.forEach(function (acc) {
		if (match && match.m[acc]) out[acc] = match.m[acc];
		if (match && match.b && typeof match.b[acc] === "number") badges[acc] = match.b[acc];
	});
	job.send({ k: "pm", d: out, b: badges }, 1);
};

// Who won the match just played (id, st: its start in s, won: "account.1,account.0,..."), read off the post-game scoreboard.
// Its type is that of the line-up the player list saved during it: at least 2 and half of that line-up are in won, and it
// was saved no longer than 5 min before the start. An older match opened from a profile has none. Answers the
// number of players and the type, n 0 without a line-up
jobs.results = function (job) {
	var id = Number(job.P.get("id")), start = Number(job.P.get("st")), won = {};
	String(job.P.get("won") || "").split(",").forEach(function (one) {
		var part = /^(\d+)\.([01])$/.exec(one);
		if (part) won[part[1]] = Number(part[2]);
	});
	var match = keptMarks().filter(function (kept) {
		var known = kept.a.filter(function (acc) { return acc in won; }).length;
		return MODES_OF_KIND[kept.k] && Date.now() - kept.t < KIND_KEEP_MS && start < kept.t / 1000 + 300 &&
			known >= 2 && known * 2 >= kept.a.length;
	})[0];
	if (!match || !(id > 0) || !(start * 1000 > Date.now() - KIND_KEEP_MS)) return job.send({ k: "res", n: 0 }, 1);
	// (k: the type the post-game page itself names, from builds that read it)
	var said = job.P.get("k") || "", kind = Object.prototype.hasOwnProperty.call(MODES_OF_KIND, said) ? said : match.k;
	var accs = Object.keys(won), modes = MODES_OF_KIND[kind];
	noteFresh(accs.filter(function (acc) { return storeResults(acc, [[id, start, modes[0], modes[1], won[acc]]]); }));
	job.send({ k: "res", n: accs.length, t: kind }, 1);
};

// ===== leaderboard =====
// Valve's leaderboards are per region and per season; an entry has a name and the accounts it may be
// (possible_account_ids), matched by name, so a listed account can be someone else's: a place is taken only when the
// player's rank points of that season are within LB_FIT of the mean of the entries next to it (the nearest above and
// below that can only be one account). Up to place LB_TOP the points may be any amount above them, and LB_TOP_FIT below.
// The player's region is the one they played most in lately (/region, kept a week, an unknown one a day). The place is looked for in the
// current season's board, else in the one before. The answer per player is kept an hour: [place, region, season number],
// or null (never after a failed request).

var LB_PREFIX = "bpm_lb2_", REGION_PREFIX = "bpm_region2_";
var LB_FIT = 750, LB_TOP = 10, LB_TOP_FIT = 1500;   // points are far apart at the top
var boards = {};   // keyed by region|leaderboard id, holds { until, entries } until the page is reloaded

// server names (also as "dpkt-<city>", European ones named by city or country) -> leaderboard region
var REGIONS = {
	Europe: /^(eu|europe|south_africa|london|frankfurt|stockholm|helsinki|vienna|falkenstein|poland|spain)/,
	NAmerica: /^us/,
	SAmerica: /^(chile|peru|argentina|south_america|brazil)/,
	Oceania: /^(australia|oceania)/,
	Asia: /^(singapore|japan|hong_kong|mp_hong_kong|seoul|asia|india|china|dubai|fujairah)/
};

function boardRegion(server) {
	var name = String(server || "").replace(/^dpkt-/, "");
	return Object.keys(REGIONS).find(function (region) { return REGIONS[region].test(name); }) || "";
}

// the value kept under key, else what load() gives, kept then; emptyTtl: how long an empty value counts (ttl)
function remembered(key, ttl, load, emptyTtl) {
	var kept = Kept.young(key, ttl);
	if (kept && (kept.v || !emptyTtl || Date.now() - kept.at < emptyTtl)) return Promise.resolve(kept.v);
	return load().then(function (value) {
		Kept.save(key, { at: Date.now(), v: value });
		return value;
	});
}

function keepBoard(name, answer) {
	var entries = (answer && answer.entries) || [];
	boards[name] = { until: Date.now() + HOUR_MS, entries: entries };
	return entries;
}

function leaderboard(region, id) {
	var name = [region, id].join("|"), held = boards[name];
	if (held && held.until > Date.now()) return Promise.resolve(held.entries);
	var path = ["/v1/leaderboard/", region, id ? "?leaderboard_id=" + id : ""].join("");
	return BPMSite.askData(path, "lb").then(keepBoard.bind(null, name));
}

function accountsOf(entry) { return entry.possible_account_ids || []; }

// every entry that may be the account: { rank, near: the accounts of the nearest entries above and below that can only
// be one account, not the player's }
function spotsOf(entries, num) {
	var ladder = entries.slice().sort(function (a, b) { return a.rank - b.rank; });
	function other(entry) {
		var ids = accountsOf(entry);
		return ids.length === 1 && ids[0] !== num;
	}
	return ladder.map(function (entry, at) {
		if (accountsOf(entry).indexOf(num) < 0) return null;
		var near = [ladder.slice(0, at).reverse(), ladder.slice(at + 1)].map(function (side) { return side.find(other); })
			.filter(Boolean).map(function (neighbor) { return accountsOf(neighbor)[0]; });
		return near.length ? { rank: entry.rank, near: near } : null;
	}).filter(Boolean);
}

// /players/rank rows -> { account: rank points }, only where the newest ranked match is one of the season's
function seasonPoints(rows, season) {
	var points = {};
	rows.forEach(function (row) {
		row = BPMSite.lostRank(row);
		var match = row && row.last_match;
		if (!match || !(match.start_time >= season.start) || (season.end && match.start_time >= season.end)) return;
		var value = match.player_rank_final_flat_progress;
		if (typeof value === "number") points[row.account_id] = value;
	});
	return points;
}

// the spot whose neighbors' points are closest to the player's: its place, or 0 when none is close enough
function fittingPlace(spots, points, num) {
	var mine = points[num];
	if (mine === undefined) return 0;
	var fits = [];
	spots.forEach(function (spot) {
		var near = spot.near.map(function (id) { return points[id]; }).filter(function (p) { return p !== undefined; });
		if (!near.length) return;
		// (two neighbors at most, so the median is their mean)
		var gap = mine - near.reduce(function (total, p) { return total + p; }, 0) / near.length;
		var top = spot.rank <= LB_TOP;
		var off = top ? Math.max(0, -gap) : Math.abs(gap);
		if (off <= (top ? LB_TOP_FIT : LB_FIT)) fits.push({ rank: spot.rank, off: off, gap: Math.abs(gap) });
	});
	fits.sort(function (a, b) { return a.off - b.off || a.gap - b.gap; });
	return fits.length ? fits[0].rank : 0;
}

// the player's place on that season's board, 0 without a fitting one; rejects when a request fails
function placeOn(region, season, num) {
	return leaderboard(region, season.lb || 0).then(function (entries) {
		var spots = spotsOf(entries, num);
		if (!spots.length) return 0;
		// the player and every neighbor in one request
		var ids = spots.reduce(function (all, spot) { return all.concat(spot.near); }, [num]);
		var once = Array.from(new Set(ids));
		return BPMSite.askData("/v1/players/rank?account_ids=" + once.join(","), "rank").then(function (rows) {
			if (!Array.isArray(rows)) return Promise.reject("rank answer");
			return fittingPlace(spots, seasonPoints(rows, season), num);
		});
	});
}

// [place, region, season number] from the current season's board, else the one before; null when on neither
function findPlace(region, num) {
	if (!region) return null;
	var list = BPMSite.seasonList(), now = currentSeason(), before = list[list.indexOf(now) - 1];
	var tries = before && before.lb ? [now, before] : [now];
	return tries.reduce(function (chain, season) {
		return chain.then(function (found) {
			return found || placeOn(region, season, num).then(function (place) {
				return place ? [place, region, season.n] : null;
			});
		});
	}, Promise.resolve(null));
}

function leaderboardPlace(acc) {
	return remembered(LB_PREFIX + acc, HOUR_MS, function () {
		return remembered(REGION_PREFIX + acc, 7 * DAY_MS, function () {
			return BPMSite.askData("/v1/players/" + acc + "/region", "region").then(function (answer) {
				return boardRegion(answer && answer.region);
			});
		}, DAY_MS).then(function (region) { return findPlace(region, Number(acc)); });
	});
}

// ===== profile: numbers =====

var METRICS_KEY = "bpm_metrics", AIM_FIELDS = ["accuracy", "crit_shot_rate"];

function keepMetrics(all) {
	var used = Object.fromEntries(AIM_FIELDS.map(function (field) { return [field, all[field]]; }));
	Kept.save(METRICS_KEY, { t: Date.now(), d: used });
	return used;
}

// how per-match stats of the last 30 days spread over all players, reused for some hours
function metrics() {
	var held = Kept.young(METRICS_KEY, 6 * HOUR_MS, "t");
	if (held) return Promise.resolve(held.d);
	var path = "/v1/analytics/player-stats/metrics";
	return BPMSite.askData(path, "analytics").then(keepMetrics).catch(function () { return null; });
}

var PERCENTILES = [1, 5, 10, 25, 50, 75, 90, 95, 99];

// where value falls among percentile1..percentile99, interpolating linearly between two of them
function percentile(value, dist) {
	if (!dist || typeof value !== "number") return null;
	var edges = PERCENTILES.map(function (mark) { return dist["percentile" + mark]; });
	// the first threshold above the value, or one that is missing
	var above = edges.findIndex(function (edge) { return typeof edge !== "number" || value < edge; });
	if (above < 0) return PERCENTILES[PERCENTILES.length - 1];
	if (typeof edges[above] !== "number") return null;
	if (!above) return PERCENTILES[0];
	var share = (value - edges[above - 1]) / (edges[above] - edges[above - 1]);
	return PERCENTILES[above - 1] + share * (PERCENTILES[above] - PERCENTILES[above - 1]);
}

function total(rows, of) {
	return rows.reduce(function (sum, row) { return sum + of(row); }, 0);
}

// weighted average of a per-hero aim rate (weights: matches played on the hero); heroes without measured aim are left
// out (sitekit.js aimMeasured)
function weighted(heroes, field) {
	var used = heroes.filter(function (hero) {
		return BPMSite.aimMeasured(hero) && typeof hero[field] === "number" && hero.matches_played;
	});
	var games = total(used, function (hero) { return hero.matches_played; });
	return games ? total(used, function (hero) { return hero.matches_played * hero[field]; }) / games : null;
}

function fixed(value, digits) {
	return typeof value === "number" ? Number(value.toFixed(digits)) : value;
}

// [rate, percentile]
function aim(heroes, field, dist) {
	var rate = weighted(heroes, field);
	return [fixed(rate, 4), fixed(percentile(rate, dist && dist[field]), 1)];
}

// [games, wins] of history rows
function record(rows) {
	var won = rows.filter(function (row) { return row[BPMRecord.MATCH_FIELDS.win]; });
	return [rows.length, won.length];
}

// one [start time, badge, points gained] for each ranked match that has a badge, in time order
function rankPoints(rows) {
	var M = BPMRecord.MATCH_FIELDS, seen = new Set();
	return rows.filter(function (row) {
		if (!(row[M.badge] > 0 && row[M.mode] === 4 && row[M.t]) || seen.has(row[M.id])) return false;
		return Boolean(seen.add(row[M.id]));
	}).map(function (row) {
		var gain = row[M.delta];
		return [row[M.t], row[M.badge], typeof gain === "number" ? gain : 0];
	}).sort(function (a, b) { return a[0] - b[0]; });
}

// highest badge of the latest season with points, as [badge, season number]; null without one
function peak(points) {
	var newest = points[points.length - 1];
	if (!newest) return null;
	var season = BPMSite.seasonOfTime(newest[0]);
	var best = points.reduce(function (high, point) {
		return point[1] > high && BPMSite.seasonOfTime(point[0]) === season ? point[1] : high;
	}, 0);
	return best ? [best, season.n] : null;
}

// match mode -> place in the streaks (Street Brawl is a game mode of its own; bots and lobbies count as none)
var STREAK_OF_MODE = { 4: 0, 1: 1 }, BOTS_AND_LOBBIES = [2, 3];

function streakType(row) {
	var M = BPMRecord.MATCH_FIELDS, game = row[M.gmode];
	if (BOTS_AND_LOBBIES.indexOf(row[M.mode]) >= 0) return -1;
	if (game === 4) return 2;
	var type = STREAK_OF_MODE[row[M.mode]];
	return game === 1 && type !== undefined ? type : -1;
}

// (1.98 rebuild 31, user 2026-12-18: the win streak of the match type being played) wins in a row up to the newest match
// of each type: [ranked, unranked, Street Brawl, all of them together (shown outside a match)]. (rebuild 34: deadlock-api's history can miss matches, so the game's own
// rows kept for the player are joined in first; Not Scored rows stay out)
function streakRows(acc, all) {
	var M = BPMRecord.MATCH_FIELDS;
	var rows = BPMRecord.mergeOwnMatches(acc, all).slice();
	// (the Not Scored ones, missing in rows, are no news either)
	var have = all.map(function (row) { return { id: row[M.id], start: row[M.t] }; })
		.concat(BPMRecord.ownMatches(acc).map(function (row) { return { id: row[0], start: row[2] }; }));
	newResults(acc, have).forEach(function (one) {
		var row = [];
		row[M.id] = one[0];
		row[M.t] = one[1];
		row[M.mode] = one[2];
		row[M.gmode] = one[3];
		row[M.win] = one[4];
		rows.push(row);
	});
	rows.sort(function (a, b) { return b[M.t] - a[M.t]; });
	return [0, 1, 2, -1].map(function (type) {
		var own = rows.filter(function (row) {
			return type < 0 ? streakType(row) >= 0 : streakType(row) === type;
		});
		var lost = own.findIndex(function (row) { return !row[M.win]; });
		return Math.min(99, lost < 0 ? own.length : lost);
	});
}

// [games, wins, kills, deaths, assists] on each hero the player has played
function heroGames(heroes) {
	var out = {};
	heroes.filter(function (hero) { return hero.hero_id && hero.matches_played > 0; }).forEach(function (hero) {
		out[hero.hero_id] = [hero.matches_played].concat([hero.wins, hero.kills, hero.deaths, hero.assists]
			.map(function (value) { return value || 0; }));
	});
	return out;
}

// [games, wins, last hits] over hero-stats rows (which give last hits per minute played)
function heroTotals(heroes) {
	return [
		total(heroes, function (hero) { return hero.matches_played || 0; }),
		total(heroes, function (hero) { return hero.wins || 0; }),
		total(heroes, function (hero) { return Math.round((hero.time_played || 0) / 60 * (hero.last_hits_per_min || 0)); })
	];
}

// ===== profile: rank progress =====

// demotion shields left after a match, null when unknown. They are set anew at every change of subrank (2.00 task 7.12):
// 3 on a I, else 1, none above Phantom I; without a change, the match's own count less the one it used.
// floor / size: where the subrank of the badge after the match starts in rank points (null without points)
function shieldsAfter(match, badge, floor, size) {
	var before = match.player_rank_initial_flat_progress;
	if (floor !== null && typeof before === "number" && (before < floor || before >= floor + size)) {
		return badge > 91 ? 0 : badge % 10 === 1 ? 3 : 1;
	}
	var had = match.player_rank_initial_demotion_protection_games;
	if (typeof had !== "number") return null;
	return Math.max(0, had - (match.player_rank_consumed_demotion_protection ? 1 : 0));
}

// What the profile keeps as saved.g and sends as "g": [badge, rank points, points into the subrank, points the subrank
// takes (both in the season of the latest ranked match; null for Eternus), 1 if that match is from an earlier season,
// its season number, win streak (current season), that match's start (unix s), demotion shields left]
function rankProgress(answer) {
	var match = answer.last_match || {}, start = match.start_time, old = oldSeason(answer);
	var final = match.player_rank_final_flat_progress;
	var points = typeof final === "number" ? final : null;
	var sub = BPMSite.stepProgressAt(answer.badge, points, start);
	var shields = shieldsAfter(match, answer.badge, sub ? points - sub.pts : null, sub ? sub.need : null);
	return [answer.badge, points, sub ? sub.pts : null, sub ? sub.need : null, old ? 1 : 0,
		start ? BPMSite.seasonOfTime(start).n : 0, old ? 0 : winStreak(answer), start || 0, shields];
}

// the same without the newest match's rank data: the last known badge, no points
function pendingProgress(answer) {
	// (an earlier season's badge: that season, not the pending match's)
	var start = answer.keptOld ? answer.keptSince : answer.last_match && answer.last_match.start_time;
	return [answer.badge, null, null, null, answer.keptOld ? 1 : 0, start ? BPMSite.seasonOfTime(start).n : 0,
		answer.keptOld ? 0 : answer.keptStreak];
}

// ===== profile: the job =====
// Fills one player's profile. Whatever is saved goes out at once. The job then gets the aim percentages, the lifetime
// sums, where the rank stands and the ranked matches (kept here for the chart, the game is just given a count). Totals from
// deadlock-api's per-hero stats arrive fast and are later replaced by the exact ones from the whole match history, which
// may need half a minute.

// saved entry field = message kind, in the order they are replayed
var REPLAY = ["t", "u", "r", "fc", "st", "p", "g", "pk", "hs", "f"];
var PROFILE_HISTORY_FRESH_MS = 15 * 60 * 1000;

function Profile(job) {
	this.job = job;
	this.acc = job.P.get("acc");
	this.saved = stored(this.acc) || { t: null, full: 0, p: null, g: null };
	this.sent = {};
	this.whole = false;   // the totals are from the full history, asked for in this job
}

Object.assign(Profile.prototype, {
	// identical to the last message of this kind: not sent again
	give: function (kind, data, extra) {
		var message = Object.assign({ k: kind, d: data }, extra);
		var text = JSON.stringify(message);
		if (this.sent[kind] === text) return;
		this.sent[kind] = text;
		this.job.send(message, 0);
	},

	// keeps a value and sends it
	publish: function (field, data, extra) {
		this.saved[field] = data;
		store(this.acc, this.saved);
		this.give(field, data, extra);
	},

	// saved.g with a newer badge look-up's streak if there is one (else a reload brought an ended flame back for a
	// moment), and with the game's newer matches
	giveRank: function (kept) {
		var g = this.saved.g.slice(), badge = storedBadge(this.acc), streak = g[6] || 0, since = g[7] || 0;
		if (badge && badge[4] > since) {
			streak = badge[3] || 0;
			since = badge[4];
		}
		// (kept in an earlier season)
		if (!g[4] && since > 0 && since < currentSeason().start) {
			g[4] = 1;
			g[6] = 0;
		}
		if (!g[4] && g.length > 6) g[6] = gameStreak(this.acc, streak, since);
		// (2.00 task 7.13) the rank calculation counts from the match at g[7] on: it needs the streak at that match too
		if (g.length > 8 && g[6] !== this.saved.g[6]) g[9] = this.saved.g[6];
		this.give("g", g, kept ? { kept: 1 } : null);
	},

	replay: function () {
		var profile = this, saved = this.saved;
		REPLAY.forEach(function (field) {
			if (!saved[field] && saved[field] !== 0) return;
			if (field === "g") return profile.giveRank(true);
			profile.give(field, saved[field], field === "t" ? { full: saved.full } : null);
		});
		var history = storedHistory(this.acc);
		if (history) this.give("h", history.p.length);
		if (!saved.t && !saved.p && !saved.g) this.job.send({ k: "open" }, 0);
	},

	// where the latest ranked match left the badge and the rank points
	loadRank: function () {
		var profile = this;
		return BPMSite.askData("/v1/players/" + this.acc + "/rank").then(function (answer) {
			if (!answer || !rankPending(answer)) return BPMSite.lostRank(answer);
			return rankFix([Object.assign({ account_id: Number(profile.acc) }, answer)])
				.then(function (list) { return list[0]; });
		}).then(function (answer) {
			if (answer && !answer.lost && typeof answer.badge === "number") profile.takeRank(answer);
		}).catch(function () { });
	},

	takeRank: function (answer) {
		var saved = this.saved;
		if (answer.pending) {
			// (a kept reading of the same badge stays)
			if (saved.g && saved.g[0] === answer.badge) return;
			saved.g = pendingProgress(answer);
		} else {
			saved.g = rankProgress(answer);
			storeBadge(this.acc, answer.badge, saved.g[4], saved.g[6], answer.last_match && answer.last_match.start_time);
		}
		store(this.acc, saved);
		this.giveRank();
	},

	// games / wins on each hero (the hover card shows those of the hero played in a match; build 150: and kills /
	// deaths / assists, for its KDA on profiles never opened), and quick totals. Resolves the rows, [] without any
	loadHeroes: function () {
		var profile = this, saved = this.saved;
		return BPMSite.askData("/v1/players/hero-stats?account_ids=" + this.acc + "&game_mode=normal").then(function (heroes) {
			var games = heroGames(heroes);
			if (!heroes.length) return heroes;
			profile.publish("hs", games);
			// (totals saved from a whole history are better than newer quick ones)
			if (!profile.whole && !saved.full) profile.publish("t", heroTotals(heroes), { full: 0 });
			return heroes;
		}).catch(function () { return []; });
	},

	loadAim: function (heroes) {
		var profile = this;
		return Promise.all([heroes, metrics()]).then(function (answers) {
			var rows = answers[0], dist = answers[1];
			// (no hero-stats answer: what was saved stays; heroes but none measured: both are saved as unknown)
			if (!rows.length) return;
			profile.publish("p", { acc: aim(rows, "accuracy", dist), hs: aim(rows, "crit_shot_rate", dist) });
		});
	},

	// the profile page saves this history to disk as well, and a copy younger than 15 minutes is good enough: meeting a
	// player again shortly afterwards needs no request and their profile appears immediately
	loadHistory: function () {
		var profile = this;
		// (new=1: the player comes from a match, so a copy from during it won't do)
		var age = this.job.P.get("new") === "1" ? 1 : PROFILE_HISTORY_FRESH_MS;
		return BPMRecord.matchLog(this.acc, true, age).then(function (history) {
			profile.takeHistory(history.d);
		}).catch(function () { });
	},

	takeHistory: function (rows) {
		var M = BPMRecord.MATCH_FIELDS, scored = rows.filter(function (row) { return !row[M.ns]; });
		var played = scored.filter(function (row) { return BPMRecord.countedMatches(row); });
		// when the earliest match that deadlock-api has for this player began
		var starts = rows.map(function (row) { return row[M.t]; }).filter(function (t) { return t > 0; });
		if (starts.length) this.publish("f", starts.reduce(function (a, b) { return Math.min(a, b); }));
		this.whole = true;
		var totals = record(played);
		totals.push(played.reduce(function (sum, row) { return sum + (row[M.lh] || 0); }, 0));
		this.saved.full = 1;
		this.publish("t", totals, { full: 1 });
		// (unranked and ranked games and wins apart, for the smurf mark's checks)
		var profile = this;
		[["u", 1], ["r", 4]].forEach(function (pair) {
			profile.publish(pair[0], record(played.filter(function (row) { return row[M.mode] === pair[1]; })));
		});
		this.publish("fc", BPMRecord.fastClimb(scored) ? 1 : 0);
		this.publish("st", streakRows(this.acc, rows));
		var points = rankPoints(scored);
		storeHistory(this.acc, points);
		this.give("h", points.length);
		var best = peak(points);
		if (best) this.publish("pk", best);
	},

	// leaderboard position, fetched only for the profile page (lb=1) because one board weighs about 0.5 MB
	loadPlace: function () {
		var profile = this;
		if (this.job.P.get("lb") !== "1") return null;
		return leaderboardPlace(this.acc).then(function (place) { profile.give("lb", place); }).catch(function () { });
	},

	run: function () {
		var job = this.job;
		this.replay();
		var rank = this.loadRank();
		pruneSometimes();
		// (seasons as deadlock-api lists them, refreshed once a day at most; the list in the code has those that existed then)
		BPMSite.fetchSeasons();
		var heroes = this.loadHeroes();
		var parts = [this.loadAim(heroes), this.loadHistory(), rank, this.loadPlace()];
		Promise.all(parts).then(function () { job.done(); });
	}
});

jobs.profile = function (job) {
	storeResults(job.P.get("acc"), jsonParam(job, "res"));
	// a profile or card shows this player: the other screens' lists load it too
	if (Number(job.P.get("seen")) > 0) noteFresh([job.P.get("acc")], Number(job.P.get("seen")));
	new Profile(job).run();
};
