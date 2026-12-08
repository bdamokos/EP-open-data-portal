// SQL filters over retained activity rows. Kept free of imports so readers
// (follow marks, availability evidence, fast reads) avoid the projection stack.
export const activityOnly="COALESCE(json_extract(body,'$.recordKind'),'document')<>'answer'";
export const answersOnly="json_extract(body,'$.recordKind')='answer'";
// Match isMotion(), including the unqualified vocabulary value.
const motionType="COALESCE(json_extract(body,'$.work_type.id'),json_extract(body,'$.work_type'))";
export const motionDocuments=`kind='document' AND (${motionType} IN ('RESOLUTION_MOTION','RESOLUTION_MOTION_JOINT') OR ${motionType} GLOB '*/RESOLUTION_MOTION' OR ${motionType} GLOB '*/RESOLUTION_MOTION_JOINT')`;
