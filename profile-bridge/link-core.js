// The bridge page's transport (link.html): how a job arrives, how its messages leave as page titles, and what every
// other link-*.js file needs from the browser storage.

// ===== browser storage =====

var Kept = {
	// the parsed entry under key, or null
	json: function (key) {
		try { return JSON.parse(BPMSite.text(key) || "null"); } catch (broken) { return null; }
	},
	// the entry if it was stored less than ttl ms ago; stamp: which field holds the time
	young: function (key, ttl, stamp) {
		var entry = Kept.json(key);
		return entry && Date.now() - entry[stamp === undefined ? "at" : stamp] < ttl ? entry : null;
	},
	save: function (key, value) { return BPMSite.put(key, JSON.stringify(value)); },
	remove: function (key) {
		try { localStorage.removeItem(key); } catch (denied) { }
	},
	// what follows prefix in every key that starts with it
	suffixes: function (prefix) {
		var found = [];
		try {
			Array.from({ length: localStorage.length }).forEach(function (unused, n) {
				var key = localStorage.key(n) || "";
				if (key.startsWith(prefix)) found.push(key.slice(prefix.length));
			});
		} catch (denied) { }
		return found;
	}
};

// text of a job parameter holding JSON, or null when it is missing or broken
function jsonParam(job, name) {
	try { return JSON.parse(job.P.get(name) || "null"); } catch (broken) { return null; }
}

function isNumber(text) { return /^\d+$/.test(text); }

// ===== titles =====

var MAX_MESSAGE = 1800;
var current = null;   // the job being answered
var savedState = null;   // the saved-answer-first state that is on (link-page.js keepFirst)

// Titles leave one at a time, far enough apart for the game to see each of them.
var Outbox = (function () {
	// (a job with rs=1 comes from a script that asks for a lost title again: its titles leave closer together)
	var GAP_MS = 250, RESEND_GAP_MS = 100;
	var waiting = [], pumping = false, count = 0;

	function title(entry) {
		var job = entry.job;
		if (entry.ack) return "ACK" + job.prefix + job.req;
		count += 1;
		// a: how the last deadlock-api request ended (sitekit.js), told once; left out when there was none since
		entry.sent = true;
		var reached = BPMSite.askApi.up;
		BPMSite.askApi.up = undefined;
		if (reached !== undefined) entry.a = reached;
		// n: which title of its job this is; r: it was asked for again
		return job.prefix + JSON.stringify({
			q: job.req, s: count, n: entry.n, r: entry.again, f: entry.last ? 1 : 0, a: entry.a, d: entry.data
		});
	}

	function pump() {
		var entry = waiting.shift();
		pumping = entry !== undefined;
		if (!pumping) return;
		document.title = title(entry);
		setTimeout(pump, entry.job.resends ? RESEND_GAP_MS : GAP_MS);
	}

	function start() {
		if (!pumping) pump();
	}

	return {
		add: function (entry) { waiting.push(entry); start(); },
		// ahead of everything else
		rush: function (entry) { waiting.unshift(entry); start(); },
		// drops what waits, except the entries keep() accepts
		filter: function (keep) { waiting = waiting.filter(keep); }
	};
})();

// ===== one job =====

// It tags what it sends with its own prefix and request number, and says nothing more once a newer job runs.
function Job(params) {
	this.P = params;
	this.prefix = params.get("p") || "";
	this.req = Number(params.get("q"));
	this.asked = false;   // an answer was queued
	this.resends = params.get("rs") === "1";
	this.log = [];   // every message of the job, to send again
}

// items in groups whose summed cost stays within room (one that is too big alone gets a group of its own)
function pack(items, room, cost) {
	var groups = [], used = Infinity;
	items.forEach(function (item) {
		var size = cost(item);
		if (used + size > room) {
			groups.push([]);
			used = 0;
		}
		groups[groups.length - 1].push(item);
		used += size;
	});
	return groups;
}

function entryCost(map) {
	return function (name) { return JSON.stringify(map[name]).length + name.length + 4; };
}

function subset(map, names) {
	return names.reduce(function (out, name) {
		out[name] = map[name];
		return out;
	}, {});
}

Object.assign(Job.prototype, {
	send: function (data, fin) {
		if (current !== this) return;
		var job = this;
		// (an answer says as much as a "started" still waiting to go out)
		if (!this.asked) Outbox.filter(function (entry) { return !(entry.ack && entry.job === job); });
		this.asked = true;
		var entry = { job: this, data: data, last: fin, n: this.log.length + 1 };
		this.log.push(entry);
		Outbox.add(entry);
	},

	// the game missed title `from`: that one and everything after it once more, in order
	again: function (from) {
		var job = this;
		if (from > job.log.length) return;
		Outbox.filter(function (entry) { return entry.job !== job; });
		job.log.slice(from - 1).forEach(function (entry) {
			// (one already sent is marked; one still waiting goes out as it would have)
			if (entry.sent) entry.again = 1;
			Outbox.add(entry);
		});
	},

	// the last message: nothing more to say, or what went wrong
	done: function () { this.send({ k: "end" }, 1); },
	fail: function (error) { this.send({ k: "err", e: String(error) }, 1); },

	// sends a map as several messages of one kind, each small enough for a title; the final one has fin set
	sendMap: function (kind, map, fin) {
		var job = this;
		var groups = pack(Object.keys(map), MAX_MESSAGE, entryCost(map));
		if (fin && !groups.length) job.done();
		groups.forEach(function (names, n) {
			job.send({ k: kind, d: subset(map, names) }, fin && n === groups.length - 1 ? 1 : 0);
		});
	},

	// sends an array in pieces { k, i: position of its first element, d: the elements, ...extra }; fin is set on the final one
	sendList: function (kind, list, fin, extra) {
		var job = this, first = 0;
		var groups = pack(list, MAX_MESSAGE - 120, function (item) { return JSON.stringify(item).length + 1; });
		if (!groups.length) groups = [[]];
		groups.forEach(function (items, n) {
			var message = Object.assign({ k: kind, i: first, d: items }, extra);
			first += items.length;
			job.send(message, fin && n === groups.length - 1 ? 1 : 0);
		});
	},

	// A message whose d can outgrow a page title (2.00 tasks 6.2, 6.9). For a script that says it can put parts together
	// (pt=1, bpm_core.js Bridge): the message without the maps named in `maps`, with split: the number of parts, then
	// those parts { k: "+", at: map, d: some of its entries }. Older scripts get the message whole.
	sendSplit: function (message, maps, fin) {
		var job = this;
		if (job.P.get("pt") !== "1" || JSON.stringify(message.d).length <= MAX_MESSAGE - 120) return job.send(message, fin);
		var rest = Object.assign({}, message.d), parts = [];
		maps.forEach(function (at) {
			var map = rest[at];
			if (!map) return;
			delete rest[at];
			pack(Object.keys(map), MAX_MESSAGE - 120, entryCost(map)).forEach(function (names) {
				parts.push({ k: "+", at: at, d: subset(map, names) });
			});
		});
		if (!parts.length) return job.send(message, fin);
		job.send(Object.assign({}, message, { d: rest, split: parts.length }), 0);
		parts.forEach(function (part, n) { job.send(part, fin && n === parts.length - 1 ? 1 : 0); });
	},

	// the accounts of a comma-separated parameter ("accs" if none is named)
	accounts: function (name) {
		return String(this.P.get(name || "accs") || "").split(",").filter(isNumber);
	}
});

// ===== a job arrives =====

var ACK_MS = 50;   // a job with no answer by then says "started" (1.98 rebuild 10)
var jobs = {};     // name -> what it does (link-saved.js, link-ranks.js, link-page.js)

// Read the job from the fragment after "#", which is there on the first load as well; script builds from before used the
// query string.
function start() {
	var text = location.hash.slice(1) || location.search.slice(1);
	var job = new Job(new URLSearchParams(text));
	if (current && current.prefix === job.prefix && current.req === job.req) {
		var from = Number(job.P.get("from"));
		if (from > 0) current.again(from);
		return;
	}
	current = job;
	// an earlier job still running on saved answers (kfRun) must not lend that to this one (2.00 task 6.8)
	if (savedState) keepFirst(null);
	// drop whatever the job before this one still had queued
	Outbox.filter(function (entry) { return entry.job === job; });
	// "ACK<prefix><req>" tells the mod the page has the job, so it waits past its 12 s "unreachable" check for a slow
	// deadlock-api answer. Script builds that don't know it take only titles starting with the prefix. Not for an answer
	// that is there at once: each title costs the gap.
	if (job.prefix) setTimeout(function () {
		if (current === job && !job.asked) Outbox.rush({ job: job, ack: true });
	}, ACK_MS);
	var name = job.P.get("job");
	if (Object.prototype.hasOwnProperty.call(jobs, name)) jobs[name](job);
	else job.fail("unknown job");
}
