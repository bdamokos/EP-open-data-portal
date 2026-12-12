// Offsets count search references, including those absent from the JSON-LD graph.
// Without a hit list only activity nodes belong to the result.
export function speechSearchPage({data,searchResults}) {
  const hits=searchResults?.hits;
  if(!hits)return data.filter(node=>node.activity_id).map(node=>({hit:{id:node.id},node}));
  const graph=new Map(data.map(node=>[node.id,node]));
  return hits.map(hit=>({hit,node:graph.get(hit?.id)}));
}
