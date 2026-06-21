const express = require("express");
const cors = require("cors");
require("dotenv").config();
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const stripe = require("stripe")(process.env.STRIPE_SECRET);
const crypto = require("crypto");

// firebase > settings > Service Accounts
const admin = require("firebase-admin");
const serviceAccount = require("./zap-shift-firebase-adminsdk.json");
admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});



const app = express();
const port = process.env.PORT || 3000;

// ======================
// Middleware
// ======================
app.use(express.json());
app.use(cors());

const verifyFBToken = async (req, res, next) => {
    const token = req.headers.authorization;
    if (!token) {
        return res.status(401).send({ message: 'unauthorized access' })
    }

    try {
        const idToken = token.split(' ')[1];
        const decoded = await admin.auth().verifyIdToken(idToken)
        req.decoded_email = decoded.email;
        next();
    }
    catch (err) {
        return res.status(401).send({ message: 'unauthorized access' })
    }
}


// ======================
// Tracking ID Generator
// ======================
function generateTrackingId() {
    const prefix = "PRCL";
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const random = crypto.randomBytes(3).toString("hex").toUpperCase();
    return `${prefix}-${date}-${random}`;
}

// ======================
// MongoDB Setup
// ======================
const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.53svpmg.mongodb.net/?appName=Cluster0`;

const client = new MongoClient(uri, {
    serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    },
});

// ======================
// Main Function
// ======================
async function run() {
    try {
        await client.connect();

        const db = client.db("zap_shift_db");
        const userCollection = db.collection("users");
        const parcelsCollection = db.collection("parcels");
        const paymentCollection = db.collection("payments");
        const ridersCollection = db.collection("riders");
        const trackingsCollection = db.collection("trackings");

        // middleware more with database access before allowing admin activity
        // must be used after verifyFBToken middleware
        const verifyAdmin = async (req, res, next) => {
            const email = req.decoded_email;
            const query = { email };
            const user = await userCollection.findOne(query);

            if (!user || user.role !== "admin") {
                return res.status(403).send({ message: "forbidden access" });
            }
            next();
        }
        const verifyRider = async (req, res, next) => {
            const email = req.decoded_email;
            const query = { email };
            const user = await userCollection.findOne(query);

            if (!user || user.role !== "rider") {
                return res.status(403).send({ message: "forbidden access" });
            }
            next();
        }

        const logTracking = async (trackingId, status) => {
            const log = {
                trackingId,
                status,
                details: status.split('_').join(' '),
                createdAt: new Date()
            }
            const result = await trackingsCollection.insertOne(log);
            return result;
        }


        // users related apis
        app.get('/users', verifyFBToken, async (req, res) => {
            const searchText = req.query.searchText;
            const query = {};
            if (searchText) {
                // query.displayName={$regex:searchText,$options:'i'}
                query.$or = [
                    { displayName: { $regex: searchText, $options: 'i' } },
                    { email: { $regex: searchText, $options: 'i' } }
                ]
            }
            const cursor = userCollection.find(query);
            const result = await cursor.toArray();
            res.send(result);
        });

        app.get('/users/:email/role', async (req, res) => {
            const email = req.params.email;
            const query = { email };
            const user = await userCollection.findOne(query);
            res.send({ role: user?.role || 'user' })
        })

        app.post('/users', async (req, res) => {
            const user = req.body;
            user.role = 'user';
            user.createdAt = new Date();

            const email = user.email;
            const userExists = await userCollection.findOne({ email });

            if (userExists) {
                return res.send({ message: 'user exists' })
            }

            const result = await userCollection.insertOne(user);
            res.send(result);
        });

        app.patch('/users/:id/role', verifyFBToken, verifyAdmin, async (req, res) => {
            const id = req.params.id;
            const roleInfo = req.body;
            const query = { _id: new ObjectId(id) };
            const updatedDoc = {
                $set: {
                    role: roleInfo.role
                }
            }
            const result = await userCollection.updateOne(query, updatedDoc);
            res.send(result);
        })


        // riders related apis
        app.get('/riders', async (req, res) => {
            const { status, district, workStatus } = req.query;
            const query = {};
            if (status) {
                query.status = status;
            }
            if (district) {
                query.district = district;
            }
            if (workStatus) {
                query.workStatus = workStatus;
            }
            const cursor = ridersCollection.find(query);
            const result = await cursor.toArray();
            res.send(result);
        })

        app.post('/riders', async (req, res) => {
            const rider = req.body;
            const result = await ridersCollection.insertOne(rider);
            res.send(result);
        })

        app.patch('/riders/:id', verifyFBToken, verifyAdmin, async (req, res) => {
            const status = req.body.status;
            const id = req.params.id;
            const query = { _id: new ObjectId(id) };
            const updatedDoc = {
                $set: {
                    status: status,
                    workStatus: 'available'
                }
            }
            const result = await ridersCollection.updateOne(query, updatedDoc);

            if (status === 'approved') {
                const email = req.body.email;
                const userQuery = { email };
                const updateUser = {
                    $set: {
                        role: 'rider'
                    }
                }
                const userResult = await userCollection.updateOne(userQuery, updateUser);
            }

            res.send(result);
        })


        // Delete a specific rider application record completely
        app.delete('/riders/:id', verifyFBToken, async (req, res) => {
            try {
                const id = req.params.id;

                // Validation guard to ensure Mongo doesn't crash on bad formatting
                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ success: false, message: "Invalid Rider ID format" });
                }

                const query = { _id: new ObjectId(id) };
                const result = await ridersCollection.deleteOne(query);

                res.send(result);
            } catch (err) {
                res.status(500).send({ success: false, error: err.message });
            }
        });


        // ======================
        // GET all parcels (by email optional)
        // ======================
        app.get("/parcels", async (req, res) => {
            try {
                const query = {};
                const { email, deliveryStatus } = req.query;
                if (email) {
                    query.senderEmail = email
                }
                if (deliveryStatus) {
                    query.deliveryStatus = deliveryStatus
                }

                const result = await parcelsCollection
                    .find(query)
                    .sort({ createdAt: -1 })
                    .toArray();

                res.send(result);
            } catch (err) {
                res.status(500).send({ success: false, error: err.message });
            }
        });

        app.get('/parcels/riders', async (req, res) => {
            const { riderEmail, deliveryStatus } = req.query;
            const query = {};
            if (riderEmail) {
                query.riderEmail = riderEmail;
            }
            if (deliveryStatus !== 'parcel_delivered') {
                // query.deliveryStatus = {$in: ['driver_assigned','rider_arriving']};
                query.deliveryStatus = { $nin: ['parcel_delivered'] };
            }
            else {
                query.deliveryStatus = deliveryStatus
            }
            const cursor = parcelsCollection.find(query);
            const result = await cursor.toArray();
            res.send(result);
        })
        // ======================
        // GET parcel by ID
        // ======================
        app.get("/parcels/:id", async (req, res) => {
            try {
                const id = req.params.id;

                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ success: false, message: "Invalid ID" });
                }

                const result = await parcelsCollection.findOne({ _id: new ObjectId(id) });
                res.send(result);
            } catch (err) {
                res.status(500).send({ success: false, error: err.message });
            }
        });

        app.get('/parcels/deliveryStatus/stats', async (req, res) => {
            const pipline = [
                {
                    $group: {
                        _id: '$deliveryStatus',
                        count: { $sum: 1 }
                    }
                },
                {
                    $project: {
                        status: "$_id",
                        count: 1,
                        _id: 0
                    }
                }
            ]
            const result = await parcelsCollection.aggregate(pipline).toArray();
            res.send(result);
        })

        app.get('/riders/delivery-per-day',async(req,res)=>{
            const email=req.query.email;
            const pipeline=[
                {
                    $match:{
                        riderEmail:email
                    }
                },
                {
                    $lookup:{
                        from:"trackings",
                        localField:"trackingId",
                        foreignField:"trackingId",
                        as:"parcel_trackings"
                    }
                },
                {
                    $unwind:"$parcel_trackings"
                },
                {
                    $match:{
                        "parcel_trackings.status":"parcel_delivered"
                    }
                },
                {
                    $addFields:{
                        deliveryDay:{
                            $dateToString:{
                                format:"%Y-%m-%d",
                                date:"$parcel_trackings.createdAt"
                            }
                        }
                    }
                },
                {
                    $group:{
                        _id:"$deliveryDay",
                        deliveredCount:{$sum:1}
                    }
                }
            ]
            const result=await parcelsCollection.aggregate(pipeline).toArray();
            res.send(result);
        })


        // ======================
        // CREATE parcel
        // ======================
        app.post("/parcels", async (req, res) => {
            try {
                const parcel = req.body;

                const trackingId = generateTrackingId();
                parcel.trackingId = trackingId;
                logTracking(trackingId, "parcel_created")

                parcel.createdAt = new Date();
                parcel.paymentStatus = "pending";


                const result = await parcelsCollection.insertOne(parcel);

                res.send(result);
            } catch (err) {
                res.status(500).send({ success: false, error: err.message });
            }
        });


        app.patch('/parcels/:id', async (req, res) => {
            const { riderId, riderName, riderEmail, trackingId } = req.body;
            const id = req.params.id;
            const query = { _id: new ObjectId(id) };

            const updatedDoc = {
                $set: {
                    deliveryStatus: 'driver_assigned',
                    riderId: riderId,
                    riderName: riderName,
                    riderEmail: riderEmail
                }
            }
            const result = await parcelsCollection.updateOne(query, updatedDoc);

            const riderQuery = { _id: new ObjectId(riderId) };
            const riderUpdatedDoc = {
                $set: {
                    workStatus: 'in_delivery'
                }
            }
            const riderResult = await ridersCollection.updateOne(riderQuery, riderUpdatedDoc);

            logTracking(trackingId, "driver_assigned")

            res.send(riderResult);
        })

        app.patch('/parcels/:id/status', async (req, res) => {
            const { deliveryStatus, riderId, trackingId } = req.body;
            console.log(req.body);
            const query = { _id: new ObjectId(req.params.id) };
            const updatedDoc = {
                $set: {
                    deliveryStatus: deliveryStatus
                }
            }

            if (deliveryStatus === 'parcel_delivered') {
                console.log("--------", req.body);
                const riderQuery = { _id: new ObjectId(riderId) };
                const riderUpdatedDoc = {
                    $set: {
                        workStatus: 'available'
                    }
                }
                const riderResult = await ridersCollection.updateOne(riderQuery, riderUpdatedDoc);

            }
            const result = await parcelsCollection.updateOne(query, updatedDoc);

            logTracking(trackingId, deliveryStatus)

            res.send(result);
        })


        // ======================
        // DELETE parcel
        // ======================
        app.delete("/parcels/:id", async (req, res) => {
            try {
                const id = req.params.id;

                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ success: false, message: "Invalid ID" });
                }

                const result = await parcelsCollection.deleteOne({ _id: new ObjectId(id) });

                res.send(result);
            } catch (err) {
                res.status(500).send({ success: false, error: err.message });
            }
        });

        // ======================
        // Stripe Checkout Session
        // ======================
        app.post("/payment-checkout-session", async (req, res) => {
            try {
                const paymentInfo = req.body;

                const amount = parseInt(paymentInfo.cost) * 100;

                const session = await stripe.checkout.sessions.create({
                    line_items: [
                        {
                            price_data: {
                                currency: "usd",
                                unit_amount: amount,
                                product_data: {
                                    name: `Payment for ${paymentInfo.parcelName}`,
                                },
                            },
                            quantity: 1,
                        },
                    ],
                    mode: "payment",
                    metadata: {
                        parcelId: paymentInfo.parcelId,
                        parcelName: paymentInfo.parcelName,
                        trackingId: paymentInfo.trackingId
                    },
                    customer_email: paymentInfo.senderEmail,
                    success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-succeeded?session_id={CHECKOUT_SESSION_ID}`,
                    cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
                });

                res.send({ url: session.url });
            } catch (err) {
                res.status(500).send({ success: false, error: err.message });
            }
        });

        // ======================
        // PAYMENT SUCCESS ROUTE (FIXED)
        // ======================
        app.patch("/payment-success", async (req, res) => {
            try {
                const sessionId = req.query.session_id;

                if (!sessionId) {
                    return res.status(400).send({ success: false, message: "Missing session_id" });
                }

                const session = await stripe.checkout.sessions.retrieve(sessionId);

                if (session.payment_status !== "paid") {
                    return res.send({ success: false });
                }

                const transactionId = session?.payment_intent;
                const id = session.metadata.parcelId;
                const trackingId = session.metadata.trackingId;

                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ success: false, message: "Invalid parcel ID" });
                }

                // 1. ATOMIC LOCK: Try to update the parcel ONLY if it isn't already paid.
                const updateResult = await parcelsCollection.updateOne(
                    {
                        _id: new ObjectId(id),
                        paymentStatus: { $ne: "paid" } // 👈 This makes it atomic!
                    },
                    {
                        $set: {
                            paymentStatus: "paid",
                            deliveryStatus: 'pending-pickup'
                        },
                    }
                );

                // 2. CONCURRENCY CHECK: If modifiedCount is 0, another request already processed this!
                if (updateResult.modifiedCount === 0) {
                    console.log(`Duplicate request blocked for trackingId: ${trackingId}`);

                    // Return early so we don't log tracking or save payment records twice
                    return res.send({
                        success: true,
                        message: "Payment already processed (Double-submit intercepted safely)",
                        transactionId,
                        trackingId
                    });
                }

                // 3. SAFE EXECUTION: This code below will now execute EXACTLY ONCE.
                const paymentDoc = {
                    amount: session.amount_total / 100,
                    currency: session.currency,
                    customerEmail: session.customer_email,
                    parcelId: id,
                    parcelName: session.metadata.parcelName,
                    transactionId: transactionId,
                    paymentStatus: session.payment_status,
                    paidAt: new Date(),
                    trackingId
                };

                const paymentResult = await paymentCollection.insertOne(paymentDoc);

                // No more duplicate checks required here; it is guarded by modifiedCount above!
                logTracking(trackingId, 'pending_pickup');

                res.send({
                    success: true,
                    updateResult,
                    paymentResult,
                    trackingId,
                    transactionId
                });
            } catch (err) {
                console.error("Payment error:", err);
                res.status(500).send({ success: false, error: err.message });
            }
        });


        // payment related apis
        app.get('/payments', verifyFBToken, async (req, res) => {
            const email = req.query.email;
            const query = {};



            if (email) {
                query.customerEmail = email;

                // check email address
                if (email !== req.decoded_email) {
                    return res.status(403).send({ message: 'forbidden access' });
                }
            }
            const cursor = paymentCollection.find(query).sort({ paidAt: -1 });
            const result = await cursor.toArray();
            res.send(result);
        });


        // tracking related apis
        app.get('/trackings/:trackingId/logs', async (req, res) => {
            const trackingId = req.params.trackingId;
            const query = { trackingId };
            const result = await trackingsCollection.find(query).toArray();
            res.send(result);
        })



        console.log("MongoDB Connected Successfully 🚀");
    } finally {
        // keep connection alive
    }
}

run().catch(console.dir);

// ======================
// Root Route
// ======================
app.get("/", (req, res) => {
    res.send("ZAP SHIFTING API 🚀");
});

// ======================
// Start Server
// ======================
app.listen(port, () => {
    console.log(`Server running on port ${port}`);
});