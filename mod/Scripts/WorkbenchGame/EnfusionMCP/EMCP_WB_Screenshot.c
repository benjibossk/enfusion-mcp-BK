/**
 * EMCP_WB_Screenshot.c - Capture the rendered frame (game view in play mode)
 *
 * System.MakeScreenshot writes a BMP. The TS side waits for the file and
 * converts it. Called via NET API TCP protocol: APIFunc = "EMCP_WB_Screenshot"
 */

class EMCP_WB_ScreenshotRequest : JsonApiStruct
{
	string path;

	void EMCP_WB_ScreenshotRequest()
	{
		RegV("path");
	}
}

class EMCP_WB_ScreenshotResponse : JsonApiStruct
{
	string status;
	string message;
	string path;

	void EMCP_WB_ScreenshotResponse()
	{
		RegV("status");
		RegV("message");
		RegV("path");
	}
}

class EMCP_WB_Screenshot : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_ScreenshotRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_ScreenshotRequest req = EMCP_WB_ScreenshotRequest.Cast(request);
		EMCP_WB_ScreenshotResponse resp = new EMCP_WB_ScreenshotResponse();
		resp.path = req.path;
		if (req.path == "")
		{
			resp.status = "error";
			resp.message = "path parameter required";
			return resp;
		}
		if (System.MakeScreenshot(req.path))
		{
			resp.status = "ok";
			resp.message = "screenshot requested";
		}
		else
		{
			resp.status = "error";
			resp.message = "System.MakeScreenshot returned false";
		}
		return resp;
	}
}
