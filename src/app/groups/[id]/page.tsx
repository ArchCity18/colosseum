import { StudyGroups } from "@/components/study-groups";
export default async function GroupDetail({params}:{params:Promise<{id:string}>}) { const {id}=await params; return <StudyGroups groupId={id}/>; }
