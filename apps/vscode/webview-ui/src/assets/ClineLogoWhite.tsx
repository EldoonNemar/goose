import { SVGProps } from "react"
import { GOOSE_LOGO_PATH, GOOSE_LOGO_VIEWBOX } from "./gooseLogoPath"

const ClineLogoWhite = (props: SVGProps<SVGSVGElement>) => (
	<svg fill="none" height="50" role="img" viewBox={GOOSE_LOGO_VIEWBOX} width="50" xmlns="http://www.w3.org/2000/svg" {...props}>
		<title>Goose</title>
		<path d={GOOSE_LOGO_PATH} fill="white" fillRule="evenodd" />
	</svg>
)
export default ClineLogoWhite
