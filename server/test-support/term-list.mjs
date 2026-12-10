// Answers the term list with everyone the stubbed rosters have listed, so a
// roster under test is already complete and needs no further records.
export function withTermList(fetchRecord) {
  const listed=new Set();
  return async(endpoint,params,options)=>{
    if(endpoint==='/meps'&&params?.['parliamentary-term'])return {payload:{data:[...listed].map(identifier=>({identifier}))},fetchedAt:'2026-10-13T00:00:00.000Z'};
    const record=await fetchRecord(endpoint,params,options);
    if(endpoint==='/meps/show-current')for(const person of record.payload?.data||[])listed.add(String(person.identifier||person.id.split('/').at(-1)));
    return record;
  };
}
