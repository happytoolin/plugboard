const repo = `${args.owner}/${args.repo}`;
const [found, wiki] = await Promise.all([
	tools.github__search_repositories({ query: `repo:${repo}`, perPage: 1, minimal_output: false }),
	tools.deepwiki__ask_wiki_question({ repoName: repo, question: args.question ?? "What is this project for, in two sentences?" }),
]);
const r = (found.items ?? found)[0];
return {
	repository: r?.full_name,
	description: r?.description,
	language: r?.language,
	stars: r?.stargazers_count,
	deepwiki: typeof wiki === "string" ? wiki : wiki?.result ?? JSON.stringify(wiki),
};
