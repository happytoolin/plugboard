const found = await tools.context7__resolve_library_id({ libraryName: args.library, query: args.topic });
const text = typeof found === "string" ? found : JSON.stringify(found);
const id = /\/[\w.-]+\/[\w.-]+(?:\/[\w.-]+)?/.exec(text.match(/library ID:?\s*(\S+)/i)?.[1] ?? text)?.[0];
if (!id) return { error: `No Context7 library for ${args.library}`, candidates: text.slice(0, 1500) };
return { libraryId: id, docs: await tools.context7__query_docs({ libraryId: id, query: args.topic }) };
