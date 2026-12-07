import { WorkspaceSection } from "@/components/workspace-section";
export default async function GroupDetail({params}:{params:Promise<{id:string}>}) { const {id}=await params; return <WorkspaceSection section="groups" groupId={id}/>; }
