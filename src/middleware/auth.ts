import { NextFunction, Request, Response } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import Participant from "../models/Participant/Participant.model";
import UserIdentifier from "../models/UserIdentifier/UserIdentifier.model";
import User from "../models/User/User.model";
import { resolveTokenRoute } from "../libs/jwt/externalIdentity";
import {
  authenticateExternalToken,
  sendExternalAuthError,
} from "./externalAuth";

type DecodedServiceJWT = {
  serviceKey: string;
};
export const verifyParticipantJWT = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (req.session.userParticipant) {
    req.userParticipant = { id: req.session.userParticipant.id };
    return next();
  }

  if (!req.headers.authorization && req.query.participant) {
    req.headers.authorization = `Bearer ${req.query.participant}`;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res
      .status(401)
      .json({ message: "Authorization header missing or invalid" });
  }

  const authorization = req.header("authorization");

  let token;

  token = authorization.split(" ")[1];

  const data = token.split(".");

  if (data.length < 3) {
    return res.status(401).json({
      message: "'" + token + "' is not a valid authorization token",
    });
  }

  try {
    if (resolveTokenRoute(token) === "external") {
      const { claims, identity } = await authenticateExternalToken(token);
      if (!identity.participant) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized resource" });
      }
      req.decodedToken = claims;
      req.userParticipant = { id: identity.participant.id };
      // Deliberately not written to the session: an external token has to be
      // re-verified on every request, otherwise the issuer's expiry and
      // revocation stop applying for the lifetime of the session cookie.
      return next();
    }
  } catch (error) {
    return sendExternalAuthError(error, res, next, (message) => ({
      success: false,
      message,
    }));
  }

  const buff = Buffer.from(data[1], "base64");
  const authObject: DecodedServiceJWT = JSON.parse(buff.toString());

  if (!authObject.serviceKey) {
    token = authHeader.slice(7);
    try {
      const decodedToken = jwt.verify(
        token,
        process.env.JWT_SECRET_KEY
      ) as JwtPayload;

      req.decodedToken = decodedToken;
      req.userParticipant = {
        id: decodedToken.sub,
      };
      req.session.userParticipant = { id: decodedToken.sub };

      next();
    } catch (error) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
  } else {
    const { serviceKey } = authObject;

    const participant = await Participant.findOne({
      clientID: serviceKey,
    }).lean();

    if (!participant)
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized resource" });

    try {
      const decoded = jwt.verify(token, participant.clientSecret);
      if (decoded) {
        req.session.userParticipant = { id: participant._id };
        return next();
      } else {
        return res.status(401).json({
          error: "token-decode-error",
          message: "Unauthorized resource",
        });
      }
    } catch (error) {
      return res
        .status(401)
        .json({ error: error, message: "Unauthorized resource" });
    }
  }
};

export const verifyUserKey = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (req.headers["x-user-key"]) {
    const userIdentifier = await UserIdentifier.findById(
      req.headers["x-user-key"]
    ).lean();

    if (!userIdentifier) {
      return res.status(401).json({
        message: "User Identifier does not exists in the consent manager.",
      });
    }

    req.userIdentifier = {
      id: userIdentifier._id,
    };
    next();
  } else {
    return res
      .status(401)
      .json({ message: "Authorization header missing or invalid" });
  }
};

export const verifyUserJWT = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (req.session.user) {
    req.user = {
      id: req.session.user.id,
    };
    return next();
  }

  if (req.headers["x-user-key"]) {
    const userIdentifier = await UserIdentifier.findById(
      req.headers["x-user-key"]
    ).lean();

    if (!userIdentifier) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }

    const userExisitingIdentifier = await User.findOne({
      identifiers: {
        $in: userIdentifier._id,
      },
    });

    if (userExisitingIdentifier) {
      // A User already links this identifier — authenticate as that User.
      req.user = {
        id: userExisitingIdentifier._id,
      };
      next();
    } else {
      // Exclude incomplete guardian-managed accounts from the email-based auto-link:
      // a child account without a password may legitimately share its email with
      // a guardian (or another user), and silently attaching this identifier to
      // an incomplete account would entangle distinct accounts.
      if (!userIdentifier.email) {
        req.userIdentifier = {
          id: userIdentifier._id,
        };
        return next();
      }

      const userExisitingEmail = await User.findOne({
        email: userIdentifier.email,
        $or: [
          { guardian: { $eq: null } }, // Autonomous user
          { password: { $exists: true } }, // OR completed account
        ],
      });

      if (!userExisitingEmail) {
        // No User links this identifier yet (e.g. the user is registered on
        // only one side of the contract). Don't reject — carry the resolved
        // userIdentifier so the controller can resolve it and drive
        // consumer-side registration.
        req.userIdentifier = {
          id: userIdentifier._id,
        };
        return next();
      }

      if (
        userExisitingEmail &&
        !userExisitingEmail.identifiers.includes(userIdentifier?._id)
      ) {
        userExisitingEmail.identifiers.push(userIdentifier?._id);
      }

      await userExisitingEmail.save();

      req.user = {
        id: userExisitingEmail._id,
      };

      next();
    }
  } else {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res
        .status(401)
        .json({ message: "Authorization header missing or invalid" });
    }

    const token = authHeader.slice(7);

    try {
      if (resolveTokenRoute(token) === "external") {
        const { claims, identity } = await authenticateExternalToken(token);
        if (!identity.user) {
          return res.status(401).json({ message: "Invalid or expired token" });
        }
        req.decodedToken = claims;
        req.user = { id: identity.user.id };
        return next();
      }
    } catch (error) {
      return sendExternalAuthError(error, res, next, (message) => ({
        message,
      }));
    }

    try {
      const decodedToken = jwt.verify(
        token,
        process.env.OAUTH_SECRET_KEY
      ) as JwtPayload;

      req.decodedToken = decodedToken;
      req.user = {
        id: decodedToken.sub,
      };

      next();
    } catch (error) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
  }
};
