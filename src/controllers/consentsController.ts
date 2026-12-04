import { NextFunction, Request, Response } from "express";
import Consent from "../models/Consent/Consent.model";
import {
  getAvailableExchangesForParticipant,
  getPrivacyNoticesFromContract,
  getPrivacyNoticesFromContractsBetweenParties,
} from "../utils/contracts";
import { NotFoundError } from "../errors/NotFoundError";
import { BadRequestError } from "../errors/BadRequestError";
import PrivacyNotice from "../models/PrivacyNotice/PrivacyNotice.model";
import UserIdentifier from "../models/UserIdentifier/UserIdentifier.model";
import User from "../models/User/User.model";
import {
  IConsentReceipt,
  IPrivacyNotice,
  IUserIdentifier,
} from "../types/models";
import Participant from "../models/Participant/Participant.model";
import { Logger } from "../libs/loggers";
import Axios from "axios";
import { setupCache } from "axios-cache-interceptor";
const instance = Axios.create();
const axios = setupCache(instance);
import * as CryptoJS from "crypto";
import { readFileSync } from "fs";
import path from "path";
import crypto from "crypto";
import _ from "lodash";
import { MailchimpClient } from "../libs/emails/mailchimp/MailchimpClient";
import { urlChecker } from "../utils/urlChecker";
import { checkUserIdentifier } from "../utils/UserIdentifierMatchingProcessor";
import mongoose from "mongoose";
import { populatePrivacyNotice } from "../utils/populatePrivacyNotice";
import { consentToConsentReceipt } from "../utils/consentReceipt";
import { consentEvent } from "../utils/consentEvent";

const consentSignaturePrivateKey = readFileSync(
  path.join(__dirname, "..", "config", "keys", "consentSignature.pem")
);

const AESKey = readFileSync(
  path.join(__dirname, "..", "config", "keys", "AESKey.pem")
);

/**
 * Gets the list of given consents of a user
 */
export const getUserConsents = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const {
      limit = "10",
      page = "1",
      receipt: receiptQuery,
      all: allQuery,
    } = req.query;
    const receipt = receiptQuery === "true";
    const all = allQuery === "true";

    const skip = (parseInt(page.toString()) - 1) * parseInt(limit.toString());

    const and: any[] = [];
    const filters = {
      $and: and,
    };

    if (!all) {
      filters["$and"].push({ child: { $exists: false } });
    }

    let consents;
    if (req.user && req.user?.id) {
      filters["$and"].push({ user: req.user?.id });

      consents = await Consent.find(filters)
        .skip(skip)
        .limit(parseInt(limit.toString()));
    } else if (req.userIdentifier && req.userIdentifier?.id) {
      filters["$and"].push({
        $or: [
          { consumerUserIdentifier: req.userIdentifier?.id },
          { providerUserIdentifier: req.userIdentifier?.id },
        ],
      });
      consents = await Consent.find(filters)
        .skip(skip)
        .limit(parseInt(limit.toString()));
    }

    const totalCount = await Consent.countDocuments();

    const totalPages = Math.ceil(totalCount / parseInt(limit.toString()));

    const consentReceipts: IConsentReceipt[] = [];

    for (const consent of consents) {
      consentReceipts.push(await consentToConsentReceipt(consent));
    }

    res.json({
      consents: receipt ? consents : consentReceipts,
      totalCount,
      totalPages,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Gets the privacy notices for a consent based on existing
 * contracts between two participants
 */
export const getPrivacyNotices = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    let { userId, providerId, consumerId } = req.params;

    // Validate userId param
    const userIdentifierCheck = await UserIdentifier.findById(userId);
    if (!userIdentifierCheck)
      return res.status(404).json({ error: "User identifier not found" });

    const privacyNotices = await getPrivacyNoticesFromContractsBetweenParties(
      providerId,
      consumerId
    );

    consumerId = Buffer.from(consumerId, "base64").toString();
    providerId = Buffer.from(providerId, "base64").toString();

    const existingPrivacyNotices: any = await PrivacyNotice.find({
      dataProvider: providerId,
      recipients: { $in: consumerId },
      archivedAt: null,
    }).lean();

    const existingPrivacyNoticesIds = existingPrivacyNotices
      .map((element: { contract: any }) => element.contract)
      .sort();

    const privacyNoticesIds = privacyNotices
      .map((element: { contract: any }) => element.contract)
      .sort();

    if (
      (!privacyNotices || privacyNotices.length === 0) &&
      (!existingPrivacyNotices || existingPrivacyNotices.length === 0)
    )
      return res.status(404).json({ error: "No contracts found" });

    const filteredPrivacyNoticesComingFromContracts: IPrivacyNotice[] = [];

    if (!_.isEqual(existingPrivacyNoticesIds, privacyNoticesIds)) {
      const filteredIds = privacyNoticesIds.filter(
        (element) => !existingPrivacyNoticesIds.includes(element)
      );

      filteredPrivacyNoticesComingFromContracts.push(
        ...privacyNotices.filter((element) =>
          filteredIds.includes(element.contract)
        )
      );

      for (const pn of filteredPrivacyNoticesComingFromContracts) {
        if (pn.data.length > 0 && pn.purposes.length > 0) {
          const newPn = new PrivacyNotice(pn);
          await newPn.save();
        }
      }
    }

    for (const pn of privacyNotices) {
      const existingPrivacyNotice = existingPrivacyNotices.find(
        (epn: any) => epn.contract === pn.contract
      );
      if (
        existingPrivacyNotice &&
        !_.isEqual(existingPrivacyNotice.data, pn.data)
      ) {
        const newPn = new PrivacyNotice(pn);
        await newPn.save();
        await PrivacyNotice.findByIdAndUpdate(existingPrivacyNotice._id, {
          archivedAt: new Date().toISOString(),
        });
      }
    }

    const finalPrivacyNotices: any = await PrivacyNotice.find({
      dataProvider: providerId,
      recipients: { $in: consumerId },
      archivedAt: null,
    }).lean();

    if (!finalPrivacyNotices || finalPrivacyNotices.length === 0)
      return res.status(404).json({ error: "No contracts found" });

    return res.json(finalPrivacyNotices);
  } catch (err) {
    next(err);
  }
};

export const getPrivacyNoticesByContract = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    let { providerURI, consumerURI, contractURI } = req.params;

    consumerURI = Buffer.from(consumerURI, "base64").toString();
    providerURI = Buffer.from(providerURI, "base64").toString();
    contractURI = Buffer.from(contractURI, "base64").toString();

    const privacyNotice = await getPrivacyNoticesFromContract(
      providerURI,
      consumerURI,
      contractURI
    );

    const existingPrivacyNotices: any = await PrivacyNotice.find({
      dataProvider: providerURI,
      recipients: { $in: consumerURI },
      contract: contractURI,
      archivedAt: null,
    }).lean();

    const existingPrivacyNoticesIds = existingPrivacyNotices
      .map((element: { contract: any }) => element.contract)
      .sort();

    const privacyNoticesId = privacyNotice.contract;

    if (!privacyNotice && !existingPrivacyNotices)
      return res.status(404).json({ error: "No contracts found" });

    if (!existingPrivacyNoticesIds.includes(privacyNoticesId)) {
      const newPn = new PrivacyNotice(privacyNotice);
      await newPn.save();
    }

    const existingPrivacyNotice = existingPrivacyNotices.find(
      (epn: any) => epn.contract === privacyNotice.contract
    );
    if (
      existingPrivacyNotice &&
      !_.isEqual(existingPrivacyNotice.data, privacyNotice.data)
    ) {
      const newPn = new PrivacyNotice(privacyNotice);
      await newPn.save();
      await PrivacyNotice.findByIdAndUpdate(existingPrivacyNotice._id, {
        archivedAt: new Date().toISOString(),
      });
    }

    const finalPrivacyNotices: any = await PrivacyNotice.find({
      dataProvider: providerURI,
      recipients: { $in: consumerURI },
      contract: privacyNoticesId,
      archivedAt: null,
    }).lean(); // This is what will be sent back
    return res.json(finalPrivacyNotices);
  } catch (err) {
    next(err);
  }
};
/**
 * Returns the privacy notice by ID
 * @author Felix Bole
 */
export const getPrivacyNoticeById = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    let consumerEmail: boolean;
    let userIdentifier;
    let sameEmailUserIdentifier;

    let pn = await PrivacyNotice.findById(req.params.privacyNoticeId).lean();
    if (!pn) {
      return res.status(404).json({ error: "Privacy notice not found" });
    }

    if (req.userIdentifier?.id) {
      userIdentifier = await UserIdentifier.findById(req.userIdentifier?.id);
      sameEmailUserIdentifier = await UserIdentifier.findOne({
        _id: {
          $ne: userIdentifier._id,
        },
        email: userIdentifier.email,
      });
    } else if (req.user.id) {
      //get User
      const user = await User.findById(req.user.id).lean();

      const provider = await Participant.findOne({
        selfDescriptionURL: pn.dataProvider,
      }).lean();
      const consumer = await Participant.findOne({
        selfDescriptionURL: pn.recipients[0],
      }).lean();

      const providerUserIdentifier = await UserIdentifier.findOne({
        attachedParticipant: provider._id,
        email: user.email,
      });

      sameEmailUserIdentifier = await UserIdentifier.findOne({
        attachedParticipant: consumer._id,
        email: user.email,
      });
    }

    pn = await populatePrivacyNotice(pn);

    if (!sameEmailUserIdentifier) {
      consumerEmail = true;
    } else {
      consumerEmail = false;
    }

    return res.json({
      ...pn,
      consumerEmail,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Gets the consent of the specified ID from the user
 */
export const getUserConsentById = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    let consent;
    if (req.user && req.user?.id) {
      const userId = req.user?.id;

      consent = await Consent.findOne({
        _id: req.params.id,
        user: userId,
      });
    } else if (req.userIdentifier && req.userIdentifier?.id) {
      consent = await Consent.findOne({
        _id: req.params.id,
        $or: [
          { consumerUserIdentifier: req.userIdentifier?.id },
          { providerUserIdentifier: req.userIdentifier?.id },
        ],
      });
    }

    if (!consent) throw new NotFoundError();

    res.json(await consentToConsentReceipt(consent));
  } catch (err) {
    next(err);
  }
};

const findMatchingUserIdentifier = async (
  email: string,
  participantId: string
) => {
  const userIdentifier = await UserIdentifier.findOne({
    email,
    attachedParticipant: participantId,
  });

  return userIdentifier;
};

/**
 * Gives consent on a contractualised data exchange
 * This method is initiated by a call from the User
 * he must be authenticated to perform it
 */
export const giveConsent = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    let userId;
    const providerUserIdentifier = await UserIdentifier.findById(
      req.userIdentifier?.id
    ).lean();
    const { privacyNoticeId, email, event = "given" } = req.body;
    let { data } = req.body;
    if (data && data.length === 0) {
      throw new BadRequestError("Data are empty", [
        { field: "data", message: "can't be empty" },
      ]);
    }

    const { triggerDataExchange } = req.query;
    const dataProcessingId: string = req.body.dataProcessingId;

    if (!privacyNoticeId) {
      throw new BadRequestError("Missing privacyNoticeId", [
        { field: "privacyNoticeId", message: "Mandatory field" },
      ]);
    }

    const privacyNotice = await PrivacyNotice.findById(privacyNoticeId);
    if (!privacyNotice)
      return res.status(404).json({ error: "privacy notice not found" });

    // Raccomodate the SD URL to the internal participant ID
    // ? What if it comes from another consent service ?
    const dataProviderSD = privacyNotice.dataProvider;
    const dataProvider = await Participant.findOne({
      selfDescriptionURL: dataProviderSD,
    }).lean();

    const dataConsumerSD =
      privacyNotice.recipients.length > 0 ? privacyNotice.recipients[0] : null;
    const dataConsumer = await Participant.findOne({
      selfDescriptionURL: dataConsumerSD,
    }).lean();

    if (!dataConsumerSD)
      return res
        .status(404)
        .json({ error: "Data consumer not found in privacy notice" });

    let consumerUserIdentifier = await UserIdentifier.findOne({
      attachedParticipant: dataConsumer?._id,
      email: providerUserIdentifier.email,
    }).lean();

    const consumerPurpose = privacyNotice.purposes[0].serviceOffering;
    const consumerServiceOffering = await axios.get(consumerPurpose, {
      headers: { "Content-Type": "application/json" },
    });
    const providerUserIdentifierDocument = await UserIdentifier.findById(
      providerUserIdentifier
    ).lean();

    //userInteraction case
    if (
      !consumerUserIdentifier &&
      !consumerServiceOffering.data.userInteraction
    ) {
      consumerUserIdentifier = await userInteraction({
        dataConsumer,
        providerUserIdentifierDocument,
        consumerUserIdentifier,
        email,
        userParticipantId:
          providerUserIdentifier.attachedParticipant.toString(),
      });
    }

    // If user identifier in consumer was not found it is possible it exists
    // for another email. If it's the case, the user should provide the email
    // used in the consumer app and the consent service should validate the
    // consent grant by mail with the provided email.
    if (
      !consumerUserIdentifier &&
      !email &&
      !consumerServiceOffering.data.userInteraction
    ) {
      const registerNewUserToConsumerSideResponse =
        await registerNewUserToConsumerSide({
          privacyNotice,
          req,
          providerUserIdentifier,
          dataProvider,
          dataConsumer,
          providerUserIdentifierDocument,
          data,
          dataProcessingId,
        });

      if (registerNewUserToConsumerSideResponse.error) {
        return res
          .status(registerNewUserToConsumerSideResponse?.status)
          .json(registerNewUserToConsumerSideResponse?.error);
      } else {
        return res
          .status(registerNewUserToConsumerSideResponse?.status)
          .json(registerNewUserToConsumerSideResponse?.consent);
      }
    }

    //email is given
    if (!consumerUserIdentifier && email) {
      const emailReattachedResponse = await emailReattached({
        email,
        dataConsumerId: dataConsumer?._id,
        dataProviderId: dataProvider?._id,
        res,
        privacyNotice,
        userId,
        providerUserIdentifier,
        data,
        triggerDataExchange,
      });

      if (emailReattachedResponse?.case === "no-consumer-identifier") {
        // Consumer has never registered this user: auto-register them on the
        // consumer side (consumer DSC -> registrationUri) instead of failing.
        const registerNewUserToConsumerSideResponse =
          await registerNewUserToConsumerSide({
            privacyNotice,
            req,
            providerUserIdentifier,
            dataProvider,
            dataConsumer,
            providerUserIdentifierDocument,
            data,
            dataProcessingId,
          });

        if (registerNewUserToConsumerSideResponse.error) {
          return res
            .status(registerNewUserToConsumerSideResponse?.status)
            .json(registerNewUserToConsumerSideResponse?.error);
        } else {
          return res
            .status(registerNewUserToConsumerSideResponse?.status)
            .json(registerNewUserToConsumerSideResponse?.consent);
        }
      } else if (emailReattachedResponse.status !== 200) {
        return res
          .status(emailReattachedResponse?.status)
          .json(emailReattachedResponse?.message);
      } else if (
        emailReattachedResponse?.case === "user-manual-registration-found" &&
        emailReattachedResponse?.userId &&
        emailReattachedResponse?.consumerUserIdentifier
      ) {
        userId = emailReattachedResponse?.userId;
        consumerUserIdentifier =
          emailReattachedResponse?.consumerUserIdentifier;
      } else if (
        emailReattachedResponse?.status === 200 &&
        emailReattachedResponse?.case !== "user-manual-registration-found"
      ) {
        return res.status(emailReattachedResponse?.status).json({
          message: emailReattachedResponse?.message,
          case: emailReattachedResponse?.case,
        });
      }
    }

    //case 3 User identifiers have the same email but no user attached to either of them
    if (providerUserIdentifier && consumerUserIdentifier && !userId) {
      const verifyUser = await User.findOne({
        identifiers: {
          $in: [providerUserIdentifier._id, consumerUserIdentifier._id],
        },
      }).lean();

      if (!verifyUser) {
        const user = new User({
          email: consumerUserIdentifier.email,
          identifiers: [providerUserIdentifier._id, consumerUserIdentifier._id],
        });
        userId = user._id;
        await user.save();
      } else {
        userId = verifyUser._id;
      }
    }

    if (userId) {
      if (data) {
        data = privacyNotice.data.filter((dt: any) => {
          if (data.includes(dt.resource)) {
            return dt;
          }
        });
      }

      const verification = await Consent.findOne({
        providerUserIdentifier: providerUserIdentifier._id,
        // The consumer-side UserIdentifier is OPTIONAL (see Consent.model.ts, where only
        // `providerUserIdentifier` is required): a data subject may be registered solely at
        // the data PROVIDER - the party that actually holds its data - and never at the
        // consumer. Guard the dereference so that subject can still consent, instead of
        // failing the request with a 500 (`Cannot read properties of null (reading '_id')`).
        ...(consumerUserIdentifier
          ? { consumerUserIdentifier: consumerUserIdentifier._id }
          : {}),
        dataProvider: dataProvider._id,
        privacyNotice: privacyNoticeId,
        data: data?.length > 0 ? data : [...privacyNotice.data],
        user: userId,
        status: {
          $nin: ["terminated", "revoked", "refused"],
        },
        recipientThirdParties:
          dataProcessingId && privacyNotice?.dataProcessings.length > 0
            ? privacyNotice?.dataProcessings.find(
                (element) => element.catalogId.toString() === dataProcessingId
              )
            : [],
      }).lean();

      //TODO UPDATE VERIFICATION
      if (verification) {
        if (triggerDataExchange) {
          return await triggerDataExchangeByConsentId(verification._id, res);
        } else {
          return res
            .status(200)
            .json(await consentToConsentReceipt(verification));
        }
      }

      //Heritance verification
      const parentConsent = await Consent.findOne({
        privacyNotice: privacyNotice._id,
        status: { $in: ["revoked", "terminated"] },
        data: data?.length > 0 ? data : [...privacyNotice.data],
        user: userId,
      });
      let parentConsentId = null;
      if (parentConsent) {
        parentConsentId = parentConsent._id;
      }

      let consent;

      if (event === "refused") {
        consent = new Consent({
          privacyNotice: privacyNotice._id,
          user: userId,
          providerUserIdentifier: providerUserIdentifier,
          consumerUserIdentifier: consumerUserIdentifier,
          dataProvider: dataProvider?._id,
          dataConsumer: dataConsumer?._id,
          recipients: privacyNotice.recipients,
          purposes: [...privacyNotice.purposes],
          data: data?.length > 0 ? data : [...privacyNotice.data],
          status: "refused",
          parent: parentConsentId,
          consented: false,
          contract: privacyNotice.contract,
          event: [consentEvent.refused],
          recipientThirdParties:
            dataProcessingId && privacyNotice?.dataProcessings.length > 0
              ? privacyNotice?.dataProcessings.find(
                  (element) => element.catalogId === dataProcessingId
                )
              : [],
        });
      } else if (event === "given") {
        consent = new Consent({
          privacyNotice: privacyNotice._id,
          user: userId,
          providerUserIdentifier: providerUserIdentifier,
          consumerUserIdentifier: consumerUserIdentifier,
          dataProvider: dataProvider?._id,
          dataConsumer: dataConsumer?._id,
          recipients: privacyNotice.recipients,
          purposes: [...privacyNotice.purposes],
          data: data?.length > 0 ? data : [...privacyNotice.data],
          status: "granted",
          parent: parentConsentId,
          consented: true,
          contract: privacyNotice.contract,
          event: [consentEvent.given],
          recipientThirdParties:
            dataProcessingId && privacyNotice?.dataProcessings.length > 0
              ? privacyNotice?.dataProcessings.find(
                  (element) => element.catalogId === dataProcessingId
                )
              : [],
        });
      } else {
        return res
          .status(400)
          .json({ error: "Wrong event type, expected 'given' or 'refused'" });
      }

      const newConsent = await consent.save();

      if (parentConsent) {
        await parentConsent.updateOne({
          child: newConsent._id,
        });
      }

      if (triggerDataExchange) {
        return await triggerDataExchangeByConsentId(newConsent._id, res);
      } else {
        return res.status(201).json(await consentToConsentReceipt(newConsent));
      }
    } else {
      return res.status(404).json({ error: "No Matching user found" });
    }
  } catch (err) {
    next(err);
  }
};

/**
 * Optional context allowing a guardian to give a consent on behalf of a
 * managed user. Additive: when omitted, processGiveConsentUser behaves exactly
 * as the regular self-service flow.
 */
export type GiveConsentOnBehalf = {
  /**
   * When set, the consent targets this user id instead of req.user.id
   * (a guardian acting on behalf of a managed account).
   */
  actingUserId?: string;
  /**
   * Extra traceability metadata stamped onto the created consent's event entry.
   */
  eventMeta?: {
    performedBy?: string;
    performedByName?: string;
    onBehalf?: boolean;
  };
  /**
   * Called right after a new consent is created and persisted (given/refused),
   * e.g. to notify the managed account's owner.
   */
  onGranted?: (consent: any) => Promise<void> | void;
};

/**
 * Gives consent on a contractualised data exchange
 * This method is initiated by a call from the User
 * he must be authenticated to perform it
 *
 * Not an Express handler: it takes a 4th `onBehalf` argument, and Express
 * treats any 4-argument function as an error handler. Routes must use
 * `giveConsentUser`; guardianship calls this function directly.
 */
export const processGiveConsentUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
  onBehalf?: GiveConsentOnBehalf
) => {
  try {
    const userId = onBehalf?.actingUserId || req.user?.id;
    if (!userId) return res.status(401).json({ error: "user unauthenticated" });

    const user = await User.findById(userId).populate<{
      identifiers: IUserIdentifier[];
    }>([{ path: "identifiers" }]);
    if (!user) return res.status(404).json({ error: "user not found" });

    const { privacyNoticeId, email, event } = req.body;
    let { data } = req.body;

    if (data && data.length === 0) {
      throw new BadRequestError("Data are empty", [
        { field: "data", message: "can't be empty" },
      ]);
    }
    const { triggerDataExchange } = req.query;
    const dataProcessingId: string = req.body.dataProcessingId;

    if (!privacyNoticeId)
      return res.status(400).json({ error: "Missing privacyNoticeId" });

    const privacyNotice = await PrivacyNotice.findById(privacyNoticeId);
    if (!privacyNotice)
      return res.status(404).json({ error: "privacy notice not found" });

    // Raccomodate the SD URL to the internal participant ID
    // ? What if it comes from another consent service ?
    const dataProviderSD = privacyNotice.dataProvider;
    const dataProvider = await Participant.findOne({
      selfDescriptionURL: dataProviderSD,
    }).lean();

    const dataConsumerSD =
      privacyNotice.recipients.length > 0 ? privacyNotice.recipients[0] : null;
    const dataConsumer = await Participant.findOne({
      selfDescriptionURL: dataConsumerSD,
    }).lean();

    if (!dataConsumerSD)
      return res
        .status(404)
        .json({ error: "Data consumer not found in privacy notice" });

    // Find user identifiers
    let providerUserIdentifier = user.identifiers.find(
      (id) =>
        id.attachedParticipant?.toString() === dataProvider?._id.toString()
    );

    if (!providerUserIdentifier) {
      //if not found in attached participants
      // search in userIdentifier to reattached it

      const userIdentifiers = await UserIdentifier.findOne({
        attachedParticipant: dataProvider?._id,
        email: user.email,
      }).lean();

      if (!userIdentifiers) {
        return res
          .status(400)
          .json({ error: "User identifier does not exist in data provider" });
      }
      if (!user.identifiers.includes(userIdentifiers._id)) {
        user.identifiers.push(userIdentifiers._id);
        await user.save();
      }

      providerUserIdentifier = userIdentifiers;
    }

    let consumerUserIdentifier = user.identifiers.find(
      (id) =>
        id.attachedParticipant?.toString() === dataConsumer?._id.toString()
    );

    if (!consumerUserIdentifier) {
      //if not found in user identifiers
      // search in userIdentifier to reattached it

      const userIdentifiers = await UserIdentifier.findOne({
        attachedParticipant: dataConsumer?._id,
        email: providerUserIdentifier.email,
      }).lean();

      if (userIdentifiers && !user.identifiers.includes(userIdentifiers._id)) {
        user.identifiers.push(userIdentifiers._id);
        await user.save();
      }

      consumerUserIdentifier = userIdentifiers;
    }

    const consumerPurpose = privacyNotice.purposes[0].serviceOffering;
    const consumerServiceOffering = await axios.get(consumerPurpose, {
      headers: { "Content-Type": "application/json" },
    });
    const providerUserIdentifierDocument = await UserIdentifier.findById(
      providerUserIdentifier
    ).lean();

    //userInteraction case
    if (
      !consumerUserIdentifier &&
      !consumerServiceOffering.data.userInteraction
    ) {
      consumerUserIdentifier = await userInteraction({
        dataConsumer,
        providerUserIdentifierDocument,
        consumerUserIdentifier,
        email,
        userParticipantId:
          providerUserIdentifier.attachedParticipant.toString(),
      });
    }

    // If user identifier in consumer was not found it is possible it exists
    // for another email. If it's the case, the user should provide the email
    // used in the consumer app and the consent service should validate the
    // consent grant by mail with the provided email.
    if (
      !consumerUserIdentifier &&
      !email &&
      !consumerServiceOffering.data.userInteraction
    ) {
      const registerNewUserToConsumerSideResponse =
        await registerNewUserToConsumerSide({
          privacyNotice,
          req,
          providerUserIdentifier,
          dataProvider,
          dataConsumer,
          providerUserIdentifierDocument,
          data,
          dataProcessingId,
          // On-behalf (guardian → child): attribute the auto-registered draft
          // consent to the child from creation so an email-less child is never
          // left unattributed (or wrongly owned by the guardian).
          userId,
          onBehalf,
        });

      if (registerNewUserToConsumerSideResponse.error) {
        return res
          .status(registerNewUserToConsumerSideResponse?.status)
          .json(registerNewUserToConsumerSideResponse?.error);
      } else {
        return res
          .status(registerNewUserToConsumerSideResponse?.status)
          .json(registerNewUserToConsumerSideResponse?.consent);
      }
    }

    //email is given
    if (!consumerUserIdentifier && email) {
      const emailReattachedResponse = await emailReattached({
        email,
        dataConsumerId: dataConsumer?._id,
        dataProviderId: dataProvider?._id,
        res,
        privacyNotice,
        userId,
        providerUserIdentifier,
        data,
        triggerDataExchange,
      });

      if (emailReattachedResponse?.case === "no-consumer-identifier") {
        // Consumer has never registered this user: auto-register them on the
        // consumer side (consumer DSC -> registrationUri) instead of failing.
        const registerNewUserToConsumerSideResponse =
          await registerNewUserToConsumerSide({
            privacyNotice,
            req,
            providerUserIdentifier,
            dataProvider,
            dataConsumer,
            providerUserIdentifierDocument,
            data,
            dataProcessingId,
            // On-behalf (guardian → child): see note above.
            userId,
            onBehalf,
          });

        if (registerNewUserToConsumerSideResponse.error) {
          return res
            .status(registerNewUserToConsumerSideResponse?.status)
            .json(registerNewUserToConsumerSideResponse?.error);
        } else {
          return res
            .status(registerNewUserToConsumerSideResponse?.status)
            .json(registerNewUserToConsumerSideResponse?.consent);
        }
      } else if (emailReattachedResponse.status !== 200) {
        return res
          .status(emailReattachedResponse?.status)
          .json(emailReattachedResponse?.message);
      } else if (
        emailReattachedResponse?.case === "user-manual-registration-found" &&
        emailReattachedResponse?.userId &&
        emailReattachedResponse?.consumerUserIdentifier
      ) {
        consumerUserIdentifier =
          emailReattachedResponse?.consumerUserIdentifier;
      } else if (
        emailReattachedResponse?.status === 200 &&
        emailReattachedResponse?.case !== "user-manual-registration-found"
      ) {
        return res.status(emailReattachedResponse?.status).json({
          message: emailReattachedResponse?.message,
          case: emailReattachedResponse?.case,
        });
      }
    }

    //case 3 User identifiers have the same email but no user attached to either of them
    if (providerUserIdentifier && consumerUserIdentifier && !userId) {
      const verifyUser = await User.findOne({
        identifiers: {
          $in: [providerUserIdentifier._id, consumerUserIdentifier._id],
        },
      }).lean();

      if (!verifyUser) {
        const user = new User({
          email: consumerUserIdentifier.email,
          identifiers: [providerUserIdentifier._id, consumerUserIdentifier._id],
        });
        await user.save();
      }
    }

    if (data) {
      data = privacyNotice.data.filter((dt: any) => {
        if (data.includes(dt.resource)) {
          return dt;
        }
      });
    }

    const verification = await Consent.findOne({
      providerUserIdentifier: providerUserIdentifier._id,
      // The consumer-side UserIdentifier is OPTIONAL (see Consent.model.ts, where only
      // `providerUserIdentifier` is required): a data subject may be registered solely at
      // the data PROVIDER - the party that actually holds its data - and never at the
      // consumer. Guard the dereference so that subject can still consent, instead of
      // failing the request with a 500 (`Cannot read properties of null (reading '_id')`).
      ...(consumerUserIdentifier
        ? { consumerUserIdentifier: consumerUserIdentifier._id }
        : {}),
      dataProvider: dataProvider._id,
      privacyNotice: privacyNoticeId,
      data: data?.length > 0 ? data : [...privacyNotice.data],
      user: userId,
      status: {
        $nin: ["terminated", "revoked", "refused"],
      },
    }).lean();

    if (verification) {
      if (triggerDataExchange) {
        return await triggerDataExchangeByConsentId(verification._id, res);
      } else {
        return res
          .status(200)
          .json(await consentToConsentReceipt(verification));
      }
    }

    //Heritance verification
    const parentConsent = await Consent.findOne({
      privacyNotice: privacyNotice._id,
      status: { $in: ["revoked", "terminated"] },
      data: data?.length > 0 ? data : [...privacyNotice.data],
      user: userId,
    });
    let parentConsentId = null;
    if (parentConsent) {
      parentConsentId = parentConsent._id;
    }

    let consent;

    if (event === "refused") {
      consent = new Consent({
        privacyNotice: privacyNotice._id,
        user: userId,
        providerUserIdentifier: providerUserIdentifier,
        consumerUserIdentifier: consumerUserIdentifier,
        dataProvider: dataProvider?._id,
        dataConsumer: dataConsumer?._id,
        recipients: privacyNotice.recipients,
        purposes: [...privacyNotice.purposes],
        data: data?.length > 0 ? data : [...privacyNotice.data],
        status: "refused",
        consented: false,
        contract: privacyNotice.contract,
        event: [{ ...consentEvent.refused, ...(onBehalf?.eventMeta ?? {}) }],
        recipientThirdParties:
          dataProcessingId && privacyNotice?.dataProcessings.length > 0
            ? privacyNotice?.dataProcessings.find(
                (element) => element.catalogId === dataProcessingId
              )
            : [],
      });
    } else if (event === "given") {
      consent = new Consent({
        privacyNotice: privacyNotice._id,
        user: userId,
        providerUserIdentifier: providerUserIdentifier,
        consumerUserIdentifier: consumerUserIdentifier,
        dataProvider: dataProvider?._id,
        dataConsumer: dataConsumer?._id,
        recipients: privacyNotice.recipients,
        purposes: [...privacyNotice.purposes],
        data: data?.length > 0 ? data : [...privacyNotice.data],
        status: "granted",
        parent: parentConsentId,
        consented: true,
        contract: privacyNotice.contract,
        event: [{ ...consentEvent.given, ...(onBehalf?.eventMeta ?? {}) }],
        recipientThirdParties:
          dataProcessingId && privacyNotice?.dataProcessings.length > 0
            ? privacyNotice?.dataProcessings.find(
                (element) => element.catalogId === dataProcessingId
              )
            : [],
      });
    } else {
      return res
        .status(400)
        .json({ error: "Wrong event type, expected 'given' or 'refused'" });
    }

    const newConsent = await consent.save();

    if (parentConsent) {
      await parentConsent.updateOne({
        $push: {
          children: newConsent._id,
        },
      });
    }

    if (onBehalf?.onGranted) {
      await onBehalf.onGranted(newConsent);
    }

    if (triggerDataExchange) {
      return await triggerDataExchangeByConsentId(newConsent._id, res);
    } else {
      return res.status(201).json(await consentToConsentReceipt(newConsent));
    }
  } catch (err) {
    next(err);
  }
};

/**
 * Express handler for POST /consents/user (self-service consent).
 * Must keep exactly 3 parameters: see processGiveConsentUser.
 */
export const giveConsentUser = (
  req: Request,
  res: Response,
  next: NextFunction
) => processGiveConsentUser(req, res, next);

/**
 * Gives consent on email validation from the user
 */
export const giveConsentOnEmailValidation = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const {
      dataProvider,
      dataConsumer,
      privacyNotice,
      data,
      triggerDataExchange: triggerDataExchangeParams,
      providerUserIdentifier,
      consumerUserIdentifier,
      providerUser,
      consumerUser,
      dataProcessingId,
    } = req.query;
    const decodedDP = decodeURIComponent(dataProvider.toString());
    const decodedDC = decodeURIComponent(dataConsumer.toString());
    const decodedPN = decodeURIComponent(privacyNotice.toString());
    let decodedData;
    let selectedData;

    if (data !== undefined && data && data !== "undefined") {
      decodedData = decodeURIComponent(data.toString());
      selectedData = JSON.parse(decodedData);
    }

    const pn = await PrivacyNotice.findById(decodedPN);
    if (!pn) return res.status(404).json({ error: "privacy notice not found" });

    const dp = await Participant.findById(decodedDP);
    if (!dp) {
      return res.status(404).json({ error: "data provider not found" });
    }

    const verify = await Consent.findOne({
      privacyNotice: privacyNotice,
      user: providerUser || consumerUser,
      dataProvider: dataProvider,
      dataConsumer: dataConsumer,
      recipients: pn.recipients,
      purposes: pn.purposes,
      data: selectedData,
      status: {
        $nin: ["terminated", "revoked", "refused"],
      },
      consented: true,
      providerUserIdentifier: providerUserIdentifier,
      consumerUserIdentifier: consumerUserIdentifier,
      contract: pn.contract,
    }).lean();

    if (verify) {
      return res.status(200).json({
        message: "Already granted consent. You may close this tab now",
      });
    }

    let userToUpdate;

    // case 2.a && case 2.c2
    if (
      providerUser &&
      consumerUserIdentifier &&
      !consumerUser &&
      providerUserIdentifier
    ) {
      userToUpdate = await User.findById(providerUser);

      if (
        userToUpdate &&
        !userToUpdate.identifiers.includes(
          new mongoose.Types.ObjectId(consumerUserIdentifier.toString())
        )
      ) {
        userToUpdate.identifiers.push(
          new mongoose.Types.ObjectId(consumerUserIdentifier.toString())
        );
      }
    }

    // case 2.b
    if (
      !providerUser &&
      !consumerUserIdentifier &&
      consumerUser &&
      providerUserIdentifier
    ) {
      userToUpdate = await User.findById(consumerUser);

      if (
        userToUpdate &&
        !userToUpdate.identifiers.includes(
          new mongoose.Types.ObjectId(providerUserIdentifier.toString())
        )
      ) {
        userToUpdate.identifiers.push(
          new mongoose.Types.ObjectId(providerUserIdentifier.toString())
        );
      }
    }

    // case 2.c2
    if (
      !providerUser &&
      consumerUserIdentifier &&
      consumerUser &&
      providerUserIdentifier
    ) {
      userToUpdate = await User.findById(consumerUser);
      if (
        userToUpdate &&
        !userToUpdate.identifiers.includes(
          new mongoose.Types.ObjectId(providerUserIdentifier.toString())
        )
      ) {
        userToUpdate.identifiers.push(
          new mongoose.Types.ObjectId(providerUserIdentifier.toString())
        );
      }
    }

    // case 2.d
    if (
      !providerUser &&
      consumerUserIdentifier &&
      !consumerUser &&
      providerUserIdentifier
    ) {
      const consumerUserIdentifierDocument = await UserIdentifier.findById(
        consumerUserIdentifier
      ).lean();
      userToUpdate = await User.findOne({
        email: consumerUserIdentifierDocument.email,
      });

      if (!userToUpdate) {
        userToUpdate = new User({
          email: consumerUserIdentifierDocument.email,
          identifiers: [consumerUserIdentifier, providerUserIdentifier],
        });
      }
    }

    const consent = new Consent({
      privacyNotice: privacyNotice,
      user: userToUpdate._id,
      dataProvider: dataProvider,
      dataConsumer: dataConsumer,
      recipients: pn.recipients,
      purposes: pn.purposes,
      data: selectedData,
      status: "granted",
      consented: true,
      providerUserIdentifier: providerUserIdentifier,
      consumerUserIdentifier: consumerUserIdentifier,
      contract: pn.contract,
      event: [consentEvent.given],
      recipientThirdParties: pn.dataProcessings
        .find((element) => element.catalogId.toString() === dataProcessingId)
        ?.infrastructureServices.map((infra) => infra.participant),
    });

    await Promise.all([userToUpdate.save(), consent.save()]);

    if (triggerDataExchangeParams) {
      try {
        const consentDocument: any = await Consent.findById(consent._id)
          .populate([{ path: "dataProvider" }])
          .lean();
        if (!consentDocument)
          return res.status(404).json({ error: "consent not found" });

        if (consentDocument.status !== "granted") {
          return res
            .status(401)
            .json({ error: "Consent has not been granted by user" });
        }

        const payload = {
          ...consentDocument,
        };

        const { signedConsent, encrypted } = encryptPayloadAndKey(payload);

        try {
          await axios.post(
            consentDocument.dataProvider.endpoints.consentExport,
            {
              signedConsent,
              encrypted,
            }
          );

          return res.status(200).json({
            message:
              "successfully sent consent to the provider's consent export endpoint to trigger the data exchange",
            consent,
          });
        } catch (err) {
          Logger.error({
            location: "consents.triggerDataExchange",
            message: err.message,
          });
          return res.status(424).json({
            error: "Failed to communicate with the data consumer connector",
            message:
              "An error occurred after calling the consent data exchange trigger endpoint of the consumer service",
          });
        }
      } catch (err) {
        next(err);
      }
    }

    return res.status(200).json({
      message: "Successfully granted consent. You may close this tab now",
    });
  } catch (err) {
    next(err);
  }
};

export const revokeConsent = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    let consent;
    if (req.user && req.user?.id) {
      const userId = req.user?.id;

      consent = await Consent.findOne({
        _id: req.params.id,
        user: userId,
      });
    } else if (req.userIdentifier?.id) {
      consent = await Consent.findOne({
        _id: req.params.id,
        $or: [
          { consumerUserIdentifier: req.userIdentifier?.id },
          { providerUserIdentifier: req.userIdentifier?.id },
        ],
      });
    }
    if (!consent) throw new NotFoundError("Consent not found");

    consent.consented = false;
    consent.status = "revoked";
    consent.event.push(consentEvent.revoked);
    await consent.save();

    res.status(200).json(await consentToConsentReceipt(consent));
  } catch (err) {
    next(err);
  }
};

/**
 * Uses a given consent to trigger a data exchange
 */
export const triggerDataExchange = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { consentId } = req.params;
    return await triggerDataExchangeByConsentId(consentId, res);
  } catch (err) {
    next(err);
  }
};

export const triggerDataExchangeByConsentId = async (
  consentId: string,
  res: Response
) => {
  try {
    const consent: any = await Consent.findById(consentId)
      .populate([
        { path: "dataConsumer", select: "-clientID -clientSecret" },
        { path: "dataProvider", select: "-clientID -clientSecret" },
      ])
      .lean();

    if (!consent) {
      return res.status(404).json({ error: "Consent not found" });
    }

    if (consent.status !== "granted") {
      return res
        .status(401)
        .json({ error: "Consent has not been granted by user" });
    }

    const payload = { ...consent };

    const { signedConsent, encrypted } = encryptPayloadAndKey(payload);

    const consentExportResponse = await axios.post(
      consent.dataProvider.endpoints.consentExport,
      { signedConsent, encrypted }
    );

    const consentReceipt = await consentToConsentReceipt(consent);

    return res.status(200).json({
      message:
        "Successfully sent consent to the provider's consent export endpoint to trigger the data exchange",
      consentReceipt,
      dataExchangeId: consentExportResponse?.data?.dataExchangeId,
    });
  } catch (err) {
    if (err.response) {
      // Error response from axios
      return res.status(424).json({
        error: "Failed to communicate with the data consumer connector",
        message:
          "An error occurred after calling the consent data exchange trigger endpoint of the consumer service",
      });
    }

    // Other errors
    Logger.error({
      location: "consents.triggerDataExchangeByConsentId",
      message: err.message,
    });
    return res.status(500).json({ error: "Internal server error" });
  }
};

/**
 * Verifies the provider generated token and attaches it to the consent
 * to be sent to the consumer
 */
export const attachTokenToConsent = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { consentId } = req.params;
    const { token, providerDataExchangeId } = req.body;
    const consent: any = await Consent.findById(consentId)
      .populate([
        { path: "dataConsumer", select: "-clientID -clientSecret" },
        { path: "dataProvider", select: "-clientID -clientSecret" },
        { path: "providerUserIdentifier" },
        { path: "consumerUserIdentifier" },
      ])
      .lean();
    if (!consent) return res.status(404).json({ error: "Consent not found" });

    const updatedConsent = await Consent.findByIdAndUpdate(
      consentId,
      {
        token: token,
      },
      { new: true }
    )
      .populate([
        { path: "dataConsumer", select: "-clientID -clientSecret" },
        { path: "dataProvider", select: "-clientID -clientSecret" },
        { path: "providerUserIdentifier" },
        { path: "consumerUserIdentifier" },
      ])
      .lean();

    const payload = {
      ...updatedConsent,
      providerDataExchangeId,
    };

    const { signedConsent, encrypted } = encryptPayloadAndKey(payload);

    try {
      await axios.post(
        consent.dataConsumer.endpoints.consentImport,
        {
          dataProviderEndpoint: consent.dataProvider.endpoints.dataExport,
          signedConsent,
          encrypted,
        },
        { headers: { "Content-Type": "application/json" } }
      );
    } catch (err) {
      Logger.error({ location: "consents.attachToken", message: err.message });
    }

    return res
      .status(200)
      .json({ message: "successfully forwarded consent to the data consumer" });
  } catch (err) {
    Logger.error(err);
    next(err);
  }
};

/**
 * Verifies the token & consent validity
 */
export const verifyToken = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { consentId } = req.params;
    const { token } = req.body;
    const consent = await Consent.findById(consentId);
    if (!consent) return res.status(404).json({ error: "Consent not found" });
    const consentToken = consent.token;
    if (!consentToken || token !== consentToken)
      return res
        .status(400)
        .json({ error: "token does not match consent token" });

    return res
      .status(200)
      .json({ message: "token matches consent token", verified: true });
  } catch (err) {
    next(err);
  }
};

export const encryptPayloadAndKey = (payload: object) => {
  try {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(
      "aes-256-cbc",
      AESKey.toString().trim(),
      iv
    );
    const signedConsent = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(payload)).toString(), "utf-8"),
      cipher.final(),
    ]);

    const privateKey = CryptoJS.createPrivateKey({
      key: consentSignaturePrivateKey.toString().trim(),
      passphrase: "",
    });
    const encrypted = CryptoJS.privateEncrypt(
      {
        key: privateKey,
        padding: crypto.constants.RSA_PKCS1_PADDING,
      },
      AESKey
    );

    return {
      signedConsent: `${iv.toString("hex")}:${signedConsent.toString("hex")}`,
      encrypted,
    };
  } catch (e) {
    Logger.error(e);
  }
};

/**
 * Returns all available exchanges for a user by participant
 */
export const getUserAvailableExchanges = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { participantId } = req.query;

    const participant = await Participant.findById(participantId).lean();

    if (!participant) {
      throw new Error("Participant not found");
    }

    const exchanges = await getAvailableExchangesForParticipant(
      participant?.selfDescriptionURL,
      "provider"
    );

    return res.status(200).json({
      participant: {
        selfDescription: participant.selfDescriptionURL,
        base64SelfDescription: Buffer.from(
          participant.selfDescriptionURL
        ).toString("base64"),
      },
      exchanges,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Returns all available exchanges for a participant
 */
export const getAvailableExchanges = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { userParticipant } = req.session;
    const { as } = req.params;

    const participant = await Participant.findById(userParticipant.id).lean();

    if (!participant) {
      throw new Error("Participant not found");
    }

    if (!as || !["provider", "consumer"].includes(as)) {
      return res.status(400).json({ error: "Missing parameters" });
    }

    const exchanges = await getAvailableExchangesForParticipant(
      participant?.selfDescriptionURL,
      as
    );

    return res.status(200).json({
      participant: {
        selfDescription: participant.selfDescriptionURL,
        base64SelfDescription: Buffer.from(
          participant.selfDescriptionURL
        ).toString("base64"),
      },
      exchanges,
    });
  } catch (err) {
    next(err);
  }
};

const dataExchanges = async (consentId: string) => {
  const consent: any = await Consent.findById(consentId)
    .populate([
      { path: "dataConsumer", select: "-clientID -clientSecret" },
      { path: "dataProvider", select: "-clientID -clientSecret" },
    ])
    .lean();
  if (!consent) throw new Error("consent not found");
  if (consent.status !== "granted") {
    throw new Error("Consent has not been granted by user");
  }

  const payload = {
    ...consent,
  };

  const { signedConsent, encrypted } = encryptPayloadAndKey(payload);

  const consentExportResponse = await axios.post(
    consent.dataProvider.endpoints.consentExport,
    {
      signedConsent,
      encrypted,
    }
  );

  return {
    dataExchangeId: consentExportResponse?.data?.dataExchangeId,
    consent,
  };
};

/**
 * Resume a given consent
 */
export const resumeConsent = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { consentId } = req.params;
    const consent: any = await Consent.findById(consentId).populate([
      { path: "dataConsumer", select: "-clientID -clientSecret" },
      { path: "dataProvider", select: "-clientID -clientSecret" },
    ]);
    if (!consent) return res.status(404).json({ error: "consent not found" });

    if (consent.status !== "pending" && consent.status !== "draft") {
      return res.status(400).json({ error: "The consent can't be resume" });
    }

    const { internalID, email } = req.body;

    //verify payload to create userIdentifier
    if (internalID && email) {
      const userIdentifier = new UserIdentifier({
        email,
        identifier: internalID,
        attachedParticipant: req.userParticipant.id,
      });

      await userIdentifier.save();

      //add missing information in consent
      consent.consumerUserIdentifier = userIdentifier._id;
      consent.consented = true;

      const user = await checkUserIdentifier(
        email,
        req.userParticipant.id,
        userIdentifier._id
      );

      // verify if data exchange can be made
      if (consent.status === "draft") {
        consent.status = "granted";
        if (!consent.user) {
          consent.user = user._id;
        }
        //save consent
        await dataExchanges(consentId);
      } else if (consent.status === "pending") {
        consent.status = "granted";
        if (!consent.user) {
          consent.user = user._id;
        }
        //save consent
        await consent.save();
      }

      //return userIdentifier and consent
      return res.status(200).json(await consentToConsentReceipt(consent));
    }
  } catch (err) {
    next(err);
  }
};

const userInteraction = async ({
  dataConsumer,
  providerUserIdentifierDocument,
  consumerUserIdentifier,
  email,
  userParticipantId,
}: {
  dataConsumer: any;
  providerUserIdentifierDocument: any;
  consumerUserIdentifier: any;
  email: string;
  userParticipantId: string;
}) => {
  // create userIdentifier for consumer
  const consumerNewUserIdentifier = new UserIdentifier({
    attachedParticipant: dataConsumer?._id.toString(),
    email: providerUserIdentifierDocument.email,
    identifier: providerUserIdentifierDocument.email,
  });

  await consumerNewUserIdentifier.save();

  // register userIdentifier into consumer DSC
  //login
  const consumerLogin = await axios.post(
    urlChecker(dataConsumer.dataspaceEndpoint, "login"),
    {
      serviceKey: dataConsumer.clientID,
      secretKey: dataConsumer.clientSecret,
    },
    {
      headers: { "Content-Type": "application/json" },
    }
  );

  const consumerRegisterUser = await axios.post(
    urlChecker(dataConsumer.dataspaceEndpoint, "private/users/register"),
    {
      email: consumerNewUserIdentifier.email,
      internalID: consumerNewUserIdentifier.identifier,
      userIdentifier: consumerNewUserIdentifier._id,
    },
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${consumerLogin.data.content.token}`,
      },
    }
  );

  if (consumerRegisterUser.data.code === 200) {
    consumerUserIdentifier = consumerNewUserIdentifier._id;
    await checkUserIdentifier(
      providerUserIdentifierDocument.email,
      dataConsumer?._id.toString(),
      consumerNewUserIdentifier._id
    );
  }

  return consumerUserIdentifier;
};

const registerNewUserToConsumerSide = async ({
  privacyNotice,
  req,
  providerUserIdentifier,
  dataProvider,
  dataConsumer,
  providerUserIdentifierDocument,
  data,
  dataProcessingId,
  userId,
  onBehalf,
}: {
  privacyNotice: IPrivacyNotice & { _id: string };
  req: any;
  providerUserIdentifier: any;
  dataProvider: any;
  dataConsumer: any;
  providerUserIdentifierDocument: any;
  data: any;
  dataProcessingId?: string;
  // When a guardian consents on behalf of a managed account, userId is the
  // child and onBehalf carries the traceability metadata; both are undefined
  // for ordinary self-consent (behaviour then identical to before).
  userId?: string;
  onBehalf?: GiveConsentOnBehalf;
}): Promise<{ consent?: any; error?: string; status: number }> => {
  //draft consent
  let consent: any;
  const verifyDraftConsent = await Consent.findOne({
    privacyNotice: privacyNotice._id,
    providerUserIdentifier: providerUserIdentifier,
    dataProvider: dataProvider?._id,
    dataConsumer: dataConsumer?._id,
    recipients: privacyNotice.recipients,
    purposes: privacyNotice.purposes,
    data: data ?? privacyNotice.data,
    status: req.query.triggerDataExchange ? "draft" : "pending",
    consented: false,
    contract: privacyNotice.contract,
  });

  // Whether this call created the draft/pending consent. Used to clean it up if
  // contacting the consumer side fails, so we never leave an orphan behind.
  const createdHere = !verifyDraftConsent;

  if (!verifyDraftConsent) {
    consent = new Consent({
      privacyNotice: privacyNotice._id,
      providerUserIdentifier: providerUserIdentifier,
      dataProvider: dataProvider?._id,
      dataConsumer: dataConsumer?._id,
      recipients: privacyNotice.recipients,
      purposes: privacyNotice.purposes,
      data: data.length > 0 ? data : [...privacyNotice.data],
      status: req.query.triggerDataExchange ? "draft" : "pending",
      consented: false,
      contract: privacyNotice.contract,
      // On-behalf only: stamp the child as the subject and carry the guardian
      // traceability onto the event. For self-consent (onBehalf undefined) this
      // is a no-op — no user is set and the event is a plain "given".
      ...(onBehalf ? { user: userId } : {}),
      event: [{ ...consentEvent.given, ...(onBehalf?.eventMeta ?? {}) }],
      recipientThirdParties: privacyNotice.dataProcessings
        .find((element) => element.catalogId.toString() === dataProcessingId)
        ?.infrastructureServices.map((infra) => infra.participant),
    });
    await consent.save();
  } else {
    consent = verifyDraftConsent;
  }

  // Delete the draft/pending consent we just created when the consumer side
  // cannot be reached, so failed attempts don't accumulate orphan consents.
  const cleanupOrphanConsent = async () => {
    if (createdHere && consent?._id) {
      await Consent.deleteOne({ _id: consent._id });
    }
  };

  //post to register user app side
  try {
    // call new dsc endpoint
    //login
    const consumerLogin = await axios.post(
      urlChecker(dataConsumer.dataspaceEndpoint, "login"),
      {
        serviceKey: dataConsumer.clientID,
        secretKey: dataConsumer.clientSecret,
      },
      {
        headers: { "Content-Type": "application/json" },
      }
    );

    const consumerRegisterUserAppSide = await axios.post(
      urlChecker(dataConsumer.dataspaceEndpoint, "private/users/app"),
      {
        email: providerUserIdentifierDocument.email,
        consentID: consent._id,
      },
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${consumerLogin.data.content.token}`,
        },
      }
    );
    if (consumerRegisterUserAppSide.status === 200) {
      return {
        status: 200,
        consent,
      };
    }

    // Consumer reached but responded with an unexpected (non-200) status.
    await cleanupOrphanConsent();
    return {
      status: 400,
      error: "Registration Error.",
    };
  } catch (e) {
    await cleanupOrphanConsent();
    if (e?.response?.status === 404) {
      return {
        status: 400,
        error: "Registration Uri error.",
      };
    } else if (e?.response?.status === 500) {
      return {
        status: 400,
        error: "Registration Error.",
      };
    } else {
      return {
        status: 400,
        error:
          "User identifier not found in provider and no email was passed in the payload to look for an existing identifier with a different user email. Please provide the email",
      };
    }
  }
};

const emailReattached = async ({
  email,
  dataConsumerId,
  dataProviderId,
  privacyNotice,
  userId,
  providerUserIdentifier,
  data,
  triggerDataExchange,
}: {
  email: any;
  dataConsumerId: string;
  dataProviderId: string;
  res: any;
  privacyNotice: any;
  userId: any;
  providerUserIdentifier: any;
  data: any;
  triggerDataExchange?: any;
}): Promise<{
  message: string;
  case?: string;
  status: number;
  userId?: string;
  consumerUserIdentifier?: any;
}> => {
  const existingConsumerUserIdentifier = await findMatchingUserIdentifier(
    email,
    dataConsumerId
  );

  if (!existingConsumerUserIdentifier) {
    // The consumer has no identifier for this email at all (brand-new user the
    // consumer doesn't know yet). Flag the case so callers can route it to
    // consumer-side auto-registration instead of dead-ending here.
    return {
      message: "No user identifier found in the consumer for email " + email,
      status: 404,
      case: "no-consumer-identifier",
    };
  } else {
    // User identifier found but not attached to the main user, requires user validation
    // by email to re-trigger the consent grant

    const providerUser = await User.findOne({
      identifiers: providerUserIdentifier._id,
    });
    const consumerUser = await User.findOne({
      identifiers: existingConsumerUserIdentifier._id,
    });

    // case 2.a User identifier from provider has user attached and user identifier from consumer has no user
    if (providerUser && !consumerUser) {
      return sendEmail({
        email,
        dataConsumerId,
        dataProviderId,
        privacyNotice,
        providerUser: providerUser._id,
        data,
        providerUserIdentifier,
        consumerUserIdentifier: existingConsumerUserIdentifier,
        triggerDataExchange,
      });
    }

    // case 2.b User identifier from Provider has no user attached and user identifier from consumer has a user attached
    if (!providerUser && consumerUser) {
      return sendEmail({
        email,
        dataConsumerId,
        dataProviderId,
        privacyNotice,
        consumerUser: consumerUser._id,
        providerUserIdentifier,
        data,
        triggerDataExchange,
      });
    }

    // case 2.c User identifier from Provider has a user attached and user identifier from consumer has another user attached
    if (providerUser && consumerUser) {
      if (providerUser._id !== consumerUser._id) {
        // case 2.c1: User identifier from Provider has a user attached and user identifier from consumer has another user attached
        // One of the users has the “manual registration” information (first name, last name etc.)
        if (providerUser.password && !consumerUser.password) {
          providerUser.identifiers.push(existingConsumerUserIdentifier._id);
          await providerUser.save();
          return {
            message: "Ok",
            status: 200,
            case: "user-manual-registration-found",
            userId: providerUser._id,
            consumerUserIdentifier: existingConsumerUserIdentifier,
          };
        }

        if (!providerUser.password && consumerUser.password) {
          consumerUser.identifiers.push(providerUserIdentifier._id);
          await consumerUser.save();
          return {
            message: "Ok",
            status: 200,
            case: "user-manual-registration-found",
            userId: consumerUser._id,
            consumerUserIdentifier: existingConsumerUserIdentifier,
          };
        }

        // case 2.c2: User identifier from Provider has a user attached and user identifier from consumer has another user attached
        // No user account have the “manual registration” information
        if (!providerUser.password && !consumerUser.password) {
          //delete useless user
          await providerUser.deleteOne();
          return sendEmail({
            email,
            dataConsumerId,
            dataProviderId,
            privacyNotice,
            providerUserIdentifier,
            consumerUserIdentifier: existingConsumerUserIdentifier,
            data,
            consumerUser: consumerUser._id,
            triggerDataExchange,
          });
        }
      }
    }

    // case 2.d None of the identifiers have a user attached
    if (!providerUser && !consumerUser) {
      return sendEmail({
        email,
        dataConsumerId,
        dataProviderId,
        privacyNotice,
        providerUserIdentifier,
        data,
        consumerUserIdentifier: existingConsumerUserIdentifier,
        triggerDataExchange,
      });
    }
  }
};

const sendEmail = async ({
  email,
  dataConsumerId,
  dataProviderId,
  privacyNotice,
  providerUser,
  consumerUser,
  providerUserIdentifier,
  data,
  consumerUserIdentifier,
  triggerDataExchange,
}: {
  email: any;
  dataConsumerId: string;
  dataProviderId: string;
  privacyNotice: any;
  providerUser?: any;
  consumerUser?: any;
  providerUserIdentifier?: any;
  data: any;
  consumerUserIdentifier?: any;
  triggerDataExchange?: any;
}) => {
  const validationURL = `${process.env.APP_ENDPOINT}${
    process.env.API_PREFIX
  }/consents/emailverification?privacyNotice=${privacyNotice.id}${
    providerUser ? `&providerUser=${providerUser}` : ""
  }${
    consumerUser ? `&consumerUser=${consumerUser}` : ""
  }&dataProvider=${dataProviderId}&dataConsumer=${dataConsumerId}${
    consumerUserIdentifier
      ? `&consumerUserIdentifier=${consumerUserIdentifier?._id}`
      : ""
  }${
    providerUserIdentifier
      ? `&providerUserIdentifier=${providerUserIdentifier?._id}`
      : ""
  }${
    triggerDataExchange ? `&triggerDataExchange=${triggerDataExchange}` : ""
  }&data=${JSON.stringify(data ?? privacyNotice.data)}`;

  await MailchimpClient.sendMessageFromLocalTemplate(
    {
      message: {
        to: [
          {
            email: process.env.MANDRILL_ENABLED
              ? email
              : process.env.MANDRILL_FROM_EMAIL,
          },
        ],
        from_email: process.env.MANDRILL_FROM_EMAIL,
        from_name: process.env.MANDRILL_FROM_NAME,
        subject: "Verify your consent request",
      },
    },
    "consentValidation",
    {
      url: validationURL,
    }
  );

  return {
    message:
      "User identifier in consumer was found using provided email, an email has been sent for the user's provided email to validate his consent grant",
    case: "email-validation-requested",
    status: 200,
  };
};

export const refuseConsent = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { consentId } = req.params;
    const consent = await Consent.findOne({
      _id: consentId,
      status: {
        $nin: ["terminated", "revoked", "refused"],
      },
    });
    if (!consent) return res.status(404).json({ error: "consent not found" });
    consent.status = "refused";
    consent.event.push(consentEvent.refused);
    consent.save();
    return res.status(200).json(await consentToConsentReceipt(consent));
  } catch (err) {
    Logger.error(err);
    next(err);
  }
};

export const reConfirmConsent = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { triggerDataExchange } = req.query;
    const { consentId } = req.params;
    const consent = await Consent.findOne({
      _id: consentId,
      status: {
        $nin: ["terminated", "revoked", "refused"],
      },
    });
    if (!consent) return res.status(404).json({ error: "consent not found" });
    consent.event.push(consentEvent.reConfirmed);
    await consent.save();

    if (triggerDataExchange) {
      return await triggerDataExchangeByConsentId(consent._id, res);
    } else {
      return res.status(200).json(await consentToConsentReceipt(consent));
    }
  } catch (err) {
    Logger.error(err);
    next(err);
  }
};

export const terminateConsent = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { consentId } = req.params;
    const consent = await Consent.findOne({
      _id: consentId,
      status: {
        $nin: ["terminated", "revoked", "refused"],
      },
    });
    if (!consent) return res.status(404).json({ error: "consent not found" });
    consent.status = "terminated";
    consent.event.push(consentEvent.terminated);
    consent.save();
    return res.status(200).json(await consentToConsentReceipt(consent));
  } catch (err) {
    Logger.error(err);
    next(err);
  }
};

/**
 * @description redirect to the PDI frontend if ENV var configured
 * @param req
 * @param res
 * @param next
 */
export const redirectPDI = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    if (process.env.PDI_ENDPOINT) {
      const { privacyNoticeId, userIdentifier } = req.query;
      if (!userIdentifier) {
        return res.status(400).json({ message: "Missing userIdentifier" });
      }
      let consent = null;

      if (userIdentifier && privacyNoticeId) {
        consent = await Consent.findOne({
          $and: [
            {
              privacyNotice: new mongoose.Types.ObjectId(
                privacyNoticeId.toString()
              ),
            },
            {
              // Only an actionable (granted) consent should be surfaced to the
              // iframe as an editable consentId. draft/pending consents are
              // internal, user-less placeholders and would wrongly flip the UI
              // to "Reconfirmer" for a brand-new user.
              status: "granted",
            },
            {
              child: { $exists: false },
            },
            {
              $or: [
                {
                  providerUserIdentifier: new mongoose.Types.ObjectId(
                    userIdentifier.toString()
                  ),
                },
                {
                  consumerUserIdentifier: new mongoose.Types.ObjectId(
                    userIdentifier.toString()
                  ),
                },
              ],
            },
          ],
        });
      }

      const participantId = req.session?.userParticipant?.id ?? "";

      if (consent) {
        return res.redirect(
          `${process.env.PDI_ENDPOINT}?userIdentifier=${
            userIdentifier ?? ""
          }&participant=${participantId}${
            privacyNoticeId ? `&privacyNoticeId=${privacyNoticeId}` : ""
          }&consentId=${consent.id}`
        );
      } else {
        return res.redirect(
          `${process.env.PDI_ENDPOINT}?userIdentifier=${
            userIdentifier ?? ""
          }&participant=${participantId}${
            privacyNoticeId ? `&privacyNoticeId=${privacyNoticeId}` : ""
          }`
        );
      }
    } else {
      return res.status(400).json({
        message: "No PDI endpoint setup.",
      });
    }
  } catch (err) {
    Logger.error(err);
    next(err);
  }
};
