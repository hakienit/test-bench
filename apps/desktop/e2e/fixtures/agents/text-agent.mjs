// Stand-in for a text agent that never answers: an AI job stays active until Test Bench ends its process.
process.stdin.resume();
setInterval(() => {}, 1000);
