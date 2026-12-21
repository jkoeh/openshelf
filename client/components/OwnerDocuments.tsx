export type DocumentsPanel = "library" | "import" | "article";

export default function OwnerDocuments(_props: {
	mode: DocumentsPanel;
	onChangePanel: (panel: DocumentsPanel) => void;
}) {
	return null;
}
